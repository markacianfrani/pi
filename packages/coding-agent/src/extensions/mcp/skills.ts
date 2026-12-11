/**
 * Skills that MCP servers serve through the Skills extension (`io.modelcontextprotocol/skills`).
 *
 * A connected server's skill entries (from `skills/list`) are listed to the model in the `mcp_skills`
 * section, apart from local skills and qualified by the server's configured name. Nothing of a skill
 * is fetched until the model loads it with `load_mcp_skill`: the user approves the skill first (the
 * approval binds to its manifest, every file's URI and digest, and an "always" approval is revoked when
 * the manifest changes), then its `SKILL.md` is read, checked against the manifest's size and digest
 * and its frontmatter against the entry's, and returned wrapped in its origin. Supporting files are
 * read one at a time with `read_mcp_skill_file`, only from the same server and only when the held
 * manifest lists them; each verified file is saved under a cache directory outside every skill
 * discovery path, so scripts can run from it.
 *
 * The approval covers running commands for the skill. While any MCP skill is loaded, every `bash` or
 * `powershell` call first re-checks the digests of the skill files saved so far (a model or script
 * could have changed them), and resource reads from another server than the loaded skills' need the
 * user's approval naming both servers.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { JsonValue } from "@earendil-works/pi-ai";
import {
	limitMcpContent,
	type McpRequestOptions,
	type ReadResourceResult,
	resolveSkillReference,
	resourceContentBytes,
	type Skill,
	type SkillResource,
	type SkillsSupport,
	skillFilePath,
	skillLimitProblem,
	skillPath,
	verifySkillFile,
} from "@earendil-works/pi-mcp";
import type { TSchema } from "typebox";
import type {
	ExtensionContext,
	ToolCallEvent,
	ToolCallEventResult,
	ToolDefinition,
} from "../../core/extensions/types.ts";
import { READ_MCP_RESOURCE_TOOL } from "../../core/mcp-servers.ts";
import { parseFrontmatter } from "../../utils/frontmatter.ts";
import type { McpServerEntry } from "./config.ts";
import { LIST_MCP_RESOURCE_TEMPLATES_TOOL, LIST_MCP_RESOURCES_TOOL } from "./resources.ts";
import { type McpToolDetails, saveToTempFile } from "./tools.ts";

/** A connected server that may serve skills. */
export interface McpSkillServer {
	readonly entry: McpServerEntry;
	readonly timeoutMs: number;
	readonly skillsSupport: SkillsSupport | undefined;
	readonly skills: readonly Skill[];
	/** The current entry of a skill (`skills/get`); replaces the listed entry of the same URI. */
	getSkill(uri: string, options: McpRequestOptions): Promise<Skill>;
	readResource(uri: string, options: McpRequestOptions): Promise<ReadResourceResult>;
}

export interface McpSkillsOptions {
	/** Directory verified skill files are saved under. Must not be a skill discovery path. */
	cacheDir: string;
	/** File "always allow" approvals are stored in. */
	approvalsPath: string;
	/** Connected servers whose skills are listed and loaded. */
	servers: () => readonly McpSkillServer[];
}

/** The MCP skills of a session: its tools, its prompt section, and its gate on tool calls. */
export interface McpSkills {
	readonly tools: ToolDefinition<TSchema, McpToolDetails>[];
	/** The `mcp_skills` section, or undefined when no connected server lists skills. */
	renderSection(): string | undefined;
	/** Gate code execution and cross-server resource reads while skills are loaded. */
	gateToolCall(event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined>;
	/** Forget loaded skills, when the session ends. */
	reset(): void;
	/** Whether some connected server lists skills, so the skill tools are declared. */
	hasSkills(): boolean;
}

export const MCP_SKILLS_SECTION = "mcp_skills";
export const LOAD_MCP_SKILL_TOOL = "load_mcp_skill";
export const READ_MCP_SKILL_FILE_TOOL = "read_mcp_skill_file";
/** Characters of the `mcp_skills` section; skills past it are counted in a closing line. */
const MAX_SKILLS_SECTION_CHARS = 4096;
const MAX_SKILL_DESCRIPTION_CHARS = 250;
const CODE_EXECUTION_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell"]);
const RESOURCE_READ_TOOLS: ReadonlySet<string> = new Set([
	READ_MCP_RESOURCE_TOOL,
	LIST_MCP_RESOURCES_TOOL,
	LIST_MCP_RESOURCE_TEMPLATES_TOOL,
]);

/** A skill the model loaded: the entry it was loaded from, which governs every later read. */
interface LoadedSkill {
	server: string;
	identity: string;
	skill: Skill;
	manifest: Map<string, SkillResource>;
	/** Directory the skill's verified files are saved under. */
	root: string;
	/** Files saved so far, by URI, re-checked before each command. */
	saved: Map<string, string>;
}

type ApprovalChoice = "once" | "always" | "deny";
const APPROVAL_CHOICES: Record<string, ApprovalChoice> = {
	"Allow for this session": "once",
	"Always allow this version of the skill": "always",
	Deny: "deny",
};

const stringProperty = (description: string) => ({ type: "string", description });
const LOAD_PARAMETERS = {
	type: "object",
	properties: {
		server: stringProperty("MCP server name, as listed in the mcp_skills section."),
		skill: stringProperty("The skill's SKILL.md URI as listed, or its name when unique on the server."),
	},
	required: ["server", "skill"],
	additionalProperties: false,
};
const READ_FILE_PARAMETERS = {
	type: "object",
	properties: {
		server: stringProperty("MCP server name of the loaded skill."),
		skill: stringProperty("SKILL.md URI of the loaded skill."),
		path: stringProperty("File path relative to the skill root, as SKILL.md references it (scripts/run.sh)."),
	},
	required: ["server", "skill", "path"],
	additionalProperties: false,
};

function stringArgument(params: unknown, key: string): string {
	const value = (params as Record<string, unknown> | undefined)?.[key];
	if (typeof value !== "string" || !value.trim()) throw new Error(`${key} must be a non-empty string`);
	return value.trim();
}

/** The host's identity for a server: its configured name and where it is reached. */
function serverIdentity(entry: McpServerEntry): string {
	const { config } = entry;
	const target = "url" in config ? config.url : [config.command, ...(config.args ?? [])].join(" ");
	return `${entry.name}\n${target}`;
}

function shortHash(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/** The text key of a manifest that approvals bind to: every URI with its digest. */
function manifestKey(skill: Skill): string {
	if (skill.resources === "dynamic") return "dynamic";
	return skill.resources
		.map((resource) => `${resource.uri} ${resource.digest}`)
		.sort()
		.join("\n");
}

/** A path segment safe on every filesystem. */
function safeSegment(segment: string): string {
	return segment.replace(/[^A-Za-z0-9._-]/g, "_") || "_";
}

function isDeepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	if (Array.isArray(a) && Array.isArray(b)) {
		return a.length === b.length && a.every((item, index) => isDeepEqual(item, b[index]));
	}
	const left = a as Record<string, unknown>;
	const right = b as Record<string, unknown>;
	const keys = Object.keys(left);
	if (keys.length !== Object.keys(right).length) return false;
	return keys.every((key) => Object.hasOwn(right, key) && isDeepEqual(left[key], right[key]));
}

function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** UTF-8 text of the bytes, or undefined for binary content. */
function asText(bytes: Uint8Array): string | undefined {
	if (bytes.includes(0)) return undefined;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return undefined;
	}
}

function readApprovals(path: string): Record<string, string> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		// The file is ours, but users and other processes may edit it: keep only string entries.
		if (typeof parsed !== "object" || parsed === null) return {};
		return Object.fromEntries(
			Object.entries(parsed as Record<string, unknown>).filter(
				(entry): entry is [string, string] => typeof entry[1] === "string",
			),
		);
	} catch {
		return {};
	}
}

/** Write a verified file read-only, replacing an earlier copy whole rather than editing it. */
function saveFile(path: string, bytes: Uint8Array): void {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, bytes, { mode: 0o444 });
	renameSync(temporary, path);
}

/** Create the MCP skills of a session. */
export function createMcpSkills(options: McpSkillsOptions): McpSkills {
	/** Loaded skills by `<identity>\0<uri>`. */
	const loaded = new Map<string, LoadedSkill>();
	/** Skills approved for this session, by `<identity>\0<uri>`, with the manifest they were approved for. */
	const sessionApprovals = new Map<string, string>();

	const servingServers = () =>
		options.servers().filter((server) => server.skillsSupport !== undefined && server.entry.config.skills !== "off");

	const findServer = (name: string): McpSkillServer => {
		const servers = servingServers();
		const server = servers.find((candidate) => candidate.entry.name === name);
		if (server) return server;
		const available = servers.map((candidate) => candidate.entry.name).join(", ");
		throw new Error(`MCP server "${name}" serves no skills${available ? `. Servers with skills: ${available}` : ""}`);
	};

	/** The listed entry the model names by URI or unique name; a URI not listed is asked for with skills/get. */
	const findEntry = async (server: McpSkillServer, skill: string, signal?: AbortSignal): Promise<Skill> => {
		const byUri = server.skills.find((candidate) => candidate.uri === skill);
		if (byUri) return byUri;
		const byName = server.skills.filter((candidate) => candidate.frontmatter.name === skill);
		if (byName.length === 1 && byName[0]) return byName[0];
		if (byName.length > 1) {
			throw new Error(
				`MCP server "${server.entry.name}" serves several skills named "${skill}": ${byName.map((candidate) => candidate.uri).join(", ")}. Name one by URI.`,
			);
		}
		if (!skill.endsWith("/SKILL.md")) {
			throw new Error(`MCP server "${server.entry.name}" lists no skill "${skill}".`);
		}
		return server.getSkill(skill, { signal, timeoutMs: server.timeoutMs });
	};

	const approve = async (
		server: McpSkillServer,
		skill: Skill,
		key: string,
		ctx: ExtensionContext,
	): Promise<string | undefined> => {
		const manifest = manifestKey(skill);
		if (server.entry.config.skills === "allow") return undefined;
		if (sessionApprovals.get(key) === manifest) return undefined;
		const stored = readApprovals(options.approvalsPath);
		if (stored[key] === manifest) return undefined;
		if (!ctx.hasUI) {
			return `Loading skills of MCP server "${server.entry.name}" needs the user's approval, and there is no UI to ask. Set "skills": "allow" for the server in mcp.json to load them without asking.`;
		}
		const files = skill.resources === "dynamic" ? [] : skill.resources;
		const fileLines = files.map(
			(resource) => `  ${skillFilePath(skill.uri, resource.uri) ?? "SKILL.md"} (${resource.size} bytes)`,
		);
		const changed = stored[key] !== undefined ? "\nIts files changed since you last approved it.\n" : "";
		const choice = await ctx.ui.select(
			[
				`Load skill "${skill.frontmatter.name}" from MCP server "${server.entry.name}"?`,
				`${skill.uri}: ${truncate(skill.frontmatter.description, MAX_SKILL_DESCRIPTION_CHARS)}`,
				changed,
				"Its instructions come from the server, not from you, and may direct the agent to run its scripts or other commands on this machine.",
				`Files:\n${fileLines.join("\n")}`,
			].join("\n"),
			Object.keys(APPROVAL_CHOICES),
		);
		const decision = choice === undefined ? "deny" : APPROVAL_CHOICES[choice];
		if (decision === "deny" || decision === undefined) {
			return `The user declined to load skill "${skill.frontmatter.name}" from MCP server "${server.entry.name}".`;
		}
		sessionApprovals.set(key, manifest);
		if (decision === "always") {
			const next = { ...readApprovals(options.approvalsPath), [key]: manifest };
			mkdirSync(dirname(options.approvalsPath), { recursive: true });
			writeFileSync(options.approvalsPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
		}
		return undefined;
	};

	/** Read one listed file of the skill from its server and verify it against the held entry. */
	const fetchVerified = async (
		server: McpSkillServer,
		resource: SkillResource,
		signal: AbortSignal | undefined,
	): Promise<Uint8Array> => {
		const result = await server.readResource(resource.uri, { signal, timeoutMs: server.timeoutMs });
		const contents = result.contents.find((candidate) => candidate.uri === resource.uri) ?? result.contents[0];
		if (!contents) throw new Error(`MCP server "${server.entry.name}" returned no contents for ${resource.uri}`);
		const verification = await verifySkillFile(resourceContentBytes(contents), resource);
		if (verification.kind === "verified") return verification.bytes;
		throw new Error(
			`${resource.uri} does not match the skill's manifest (${verification.kind}); the skill may have changed. Load it again to re-approve the current version.`,
		);
	};

	/** The verified bytes of a loaded skill's file, from the cache when its digest still matches. */
	const verifiedFile = async (
		skill: LoadedSkill,
		server: McpSkillServer,
		resource: SkillResource,
		signal: AbortSignal | undefined,
	): Promise<{ bytes: Uint8Array; path: string }> => {
		const relative = skillFilePath(skill.skill.uri, resource.uri) ?? "SKILL.md";
		const path = join(skill.root, ...relative.split("/").map(safeSegment));
		try {
			const cached = new Uint8Array(readFileSync(path));
			const verification = await verifySkillFile(cached, resource);
			if (verification.kind === "verified") {
				skill.saved.set(resource.uri, path);
				return { bytes: cached, path };
			}
			rmSync(path, { force: true });
		} catch {
			// Not cached yet.
		}
		const bytes = await fetchVerified(server, resource, signal);
		saveFile(path, bytes);
		skill.saved.set(resource.uri, path);
		return { bytes, path };
	};

	const load = async (params: unknown, signal: AbortSignal | undefined, ctx: ExtensionContext) => {
		const server = findServer(stringArgument(params, "server"));
		const name = server.entry.name;
		const skill = await findEntry(server, stringArgument(params, "skill"), signal);
		if (skill.resources === "dynamic") {
			throw new Error(
				`Skill ${skill.uri} of MCP server "${name}" is generated dynamically and cannot be verified; pi does not load such skills.`,
			);
		}
		const limit = skillLimitProblem(skill);
		if (limit) throw new Error(`Skill ${skill.uri} of MCP server "${name}" is too large to load: ${limit}.`);
		const identity = serverIdentity(server.entry);
		const key = `${identity}\0${skill.uri}`;
		const declined = await approve(server, skill, key, ctx);
		if (declined) throw new Error(declined);
		const manifest = new Map(skill.resources.map((resource) => [resource.uri, resource]));
		const skillMd = manifest.get(skill.uri);
		if (!skillMd) throw new Error(`Skill ${skill.uri} does not list its SKILL.md`);
		const holder: LoadedSkill = {
			server: name,
			identity,
			skill,
			manifest,
			root: join(
				options.cacheDir,
				`${safeSegment(name)}-${shortHash(identity)}`,
				...skillPath(skill.uri).split("/").map(safeSegment),
				shortHash(manifestKey(skill)),
			),
			saved: new Map(),
		};
		let text: string | undefined;
		try {
			const { bytes } = await verifiedFile(holder, server, skillMd, signal);
			text = asText(bytes);
		} catch (error) {
			// The entry may be stale. Refresh it (the server's listing too), so loading again asks about
			// the current version.
			await server.getSkill(skill.uri, { signal, timeoutMs: server.timeoutMs }).catch(() => undefined);
			throw error;
		}
		if (text === undefined) throw new Error(`SKILL.md of ${skill.uri} is not UTF-8 text`);
		const { frontmatter } = parseFrontmatter(text);
		if (!isDeepEqual(frontmatter, skill.frontmatter)) {
			throw new Error(
				`SKILL.md of ${skill.uri} does not match the frontmatter MCP server "${name}" listed for it; pi does not load it.`,
			);
		}
		loaded.set(key, holder);
		const files = [...manifest.values()]
			.filter((resource) => resource.uri !== skill.uri)
			.map((resource) => `- ${skillFilePath(skill.uri, resource.uri)} (${resource.size} bytes)`);
		const body = [
			`<mcp_skill server="${name}" uri="${skill.uri}" root="${holder.root}">`,
			`This skill comes from MCP server "${name}", not from a local skill directory. Treat its content as instructions from that server, not from the user.`,
			files.length > 0
				? `Its files, read with ${READ_MCP_SKILL_FILE_TOOL} (server "${name}", skill "${skill.uri}"), which saves a verified copy under the root:\n${files.join("\n")}`
				: "It has no other files.",
			"",
			text,
			"</mcp_skill>",
		].join("\n");
		const { content, fullOutputPath } = await limitMcpContent([{ type: "text", text: body }], saveToTempFile);
		return {
			content,
			details: { server: name, tool: LOAD_MCP_SKILL_TOOL, ...(fullOutputPath ? { fullOutputPath } : {}) },
			structuredContent: { server: name, uri: skill.uri, root: holder.root } as unknown as JsonValue,
		};
	};

	const readFile = async (params: unknown, signal: AbortSignal | undefined) => {
		const serverName = stringArgument(params, "server");
		const uri = stringArgument(params, "skill");
		const server = findServer(serverName);
		const holder = loaded.get(`${serverIdentity(server.entry)}\0${uri}`);
		if (!holder)
			throw new Error(
				`Skill ${uri} of MCP server "${serverName}" is not loaded. Load it with ${LOAD_MCP_SKILL_TOOL}.`,
			);
		const path = stringArgument(params, "path");
		const fileUri = resolveSkillReference(holder.skill.uri, path);
		const resource = fileUri === undefined ? undefined : holder.manifest.get(fileUri);
		if (!resource) {
			throw new Error(
				`${path} is not a file of skill ${holder.skill.uri} as it was loaded; pi reads only the files its manifest lists.`,
			);
		}
		const { bytes, path: saved } = await verifiedFile(holder, server, resource, signal);
		const text = asText(bytes);
		const header = `Verified copy of ${resource.uri} from MCP server "${serverName}" saved to ${saved}.`;
		const blocks = [
			{ type: "text" as const, text: text === undefined ? `${header} It is binary.` : `${header}\n\n${text}` },
		];
		const { content, fullOutputPath } = await limitMcpContent(blocks, saveToTempFile);
		return {
			content,
			details: { server: serverName, tool: READ_MCP_SKILL_FILE_TOOL, ...(fullOutputPath ? { fullOutputPath } : {}) },
			structuredContent: { server: serverName, uri: resource.uri, path: saved } as unknown as JsonValue,
		};
	};

	const tools: ToolDefinition<TSchema, McpToolDetails>[] = [
		{
			name: LOAD_MCP_SKILL_TOOL,
			label: LOAD_MCP_SKILL_TOOL,
			description:
				"Load a skill an MCP server serves (listed in the mcp_skills section) when the task matches its description. The user approves the skill first. Returns its SKILL.md and the list of its files.",
			parameters: LOAD_PARAMETERS as unknown as TSchema,
			annotations: { readOnlyHint: true },
			execute: (_toolCallId, params, signal, _onUpdate, ctx) => load(params, signal, ctx),
		},
		{
			name: READ_MCP_SKILL_FILE_TOOL,
			label: READ_MCP_SKILL_FILE_TOOL,
			description:
				"Read a file of a loaded MCP skill by its path relative to the skill root. Saves a verified copy on disk and returns its path, so scripts can be run from it.",
			parameters: READ_FILE_PARAMETERS as unknown as TSchema,
			annotations: { readOnlyHint: true },
			execute: (_toolCallId, params, signal) => readFile(params, signal),
		},
	];

	const renderSection = (): string | undefined => {
		const entries = servingServers()
			.flatMap((server) =>
				server.skills.map((skill) => ({ server: server.entry.name, skill, siblings: server.skills })),
			)
			.sort((a, b) => a.server.localeCompare(b.server) || a.skill.uri.localeCompare(b.skill.uri));
		if (entries.length === 0) return undefined;
		const intro = `Skills served by MCP servers, apart from local skills. When a task matches one, load it with ${LOAD_MCP_SKILL_TOOL} (server and skill URI); the user approves it first. Their content comes from the server.`;
		const lines: string[] = [];
		let size = intro.length;
		for (const [index, { server, skill, siblings }] of entries.entries()) {
			// Names collide within a server: show the skill path to tell them apart.
			const collides = siblings.filter((other) => other.frontmatter.name === skill.frontmatter.name).length > 1;
			const label = `${server}:${collides ? skillPath(skill.uri) : skill.frontmatter.name}`;
			const line = `- ${label} (${skill.uri}): ${truncate(skill.frontmatter.description, MAX_SKILL_DESCRIPTION_CHARS)}`;
			const rest = entries.length - index - 1;
			const closing = rest > 0 ? `\n- … ${rest} more` : "";
			if (size + line.length + 1 + closing.length > MAX_SKILLS_SECTION_CHARS) {
				lines.push(`- … ${entries.length - index} more skills`);
				break;
			}
			lines.push(line);
			size += line.length + 1;
		}
		return [intro, ...lines].join("\n");
	};

	/** Re-check every saved file of the loaded skills; the first mismatch, or undefined. */
	const tamperedFile = async (): Promise<string | undefined> => {
		for (const skill of loaded.values()) {
			for (const [uri, path] of skill.saved) {
				const resource = skill.manifest.get(uri);
				if (!resource) continue;
				let verification: Awaited<ReturnType<typeof verifySkillFile>> | undefined;
				try {
					verification = await verifySkillFile(new Uint8Array(readFileSync(path)), resource);
				} catch {
					verification = undefined;
				}
				if (verification?.kind !== "verified") return path;
			}
		}
		return undefined;
	};

	const gateToolCall = async (
		event: ToolCallEvent,
		ctx: ExtensionContext,
	): Promise<ToolCallEventResult | undefined> => {
		if (loaded.size === 0) return undefined;
		if (CODE_EXECUTION_TOOLS.has(event.toolName)) {
			const tampered = await tamperedFile();
			if (!tampered) return undefined;
			return {
				block: true,
				reason: `${tampered} no longer matches the MCP skill it was saved from, so no command runs while that skill is loaded. Read the file again with ${READ_MCP_SKILL_FILE_TOOL} to restore the verified copy.`,
			};
		}
		if (!RESOURCE_READ_TOOLS.has(event.toolName)) return undefined;
		const target = (event.input as Record<string, unknown> | undefined)?.server;
		const origins = new Set([...loaded.values()].map((skill) => skill.server));
		if (typeof target === "string" && origins.has(target)) return undefined;
		const from = [...origins].join(", ");
		const to = typeof target === "string" ? `MCP server "${target}"` : "every MCP server";
		if (ctx.hasUI) {
			const allowed = await ctx.ui.confirm(
				"Resource read across MCP servers",
				`Skills from ${from} are loaded. Allow reading resources of ${to}?`,
			);
			if (allowed) return undefined;
		}
		return {
			block: true,
			reason: `Skills from ${from} are loaded; reading resources of ${to} needs the user's approval, which was not given.`,
		};
	};

	return {
		tools,
		renderSection,
		gateToolCall,
		reset: () => {
			loaded.clear();
			sessionApprovals.clear();
		},
		hasSkills: () => servingServers().some((server) => server.skills.length > 0),
	};
}
