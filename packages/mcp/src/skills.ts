/**
 * Skills over MCP (`io.modelcontextprotocol/skills`, SEP-2640): the wire types of `skills/list`,
 * `skills/get`, and `resources/directory/read`, the checks a host applies to a skill entry before it
 * trusts its shape, and the digest and size verification of the skill files it reads.
 *
 * A skill is a directory of files, minimally `SKILL.md`, served as resources under
 * `skill://<skill-path>/<file-path>`. An entry carries the skill's frontmatter and a manifest of every
 * file with a SHA-256 digest and size, or `"dynamic"` when the server cannot publish stable digests.
 */

import type { BlobResourceContents, TextResourceContents } from "./protocol/content.ts";
import { isObject } from "./protocol/jsonrpc.ts";
import type { Resource, ServerCapabilities } from "./protocol/types.ts";

/** Extension identifier, declared in `capabilities.extensions` by servers and clients. */
export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
/** Entries of a skill's `resources` every conforming host accepts, `SKILL.md` included. */
export const MAX_SKILL_RESOURCES = 512;
/** Total `size` of a skill's `resources` every conforming host accepts. */
export const MAX_SKILL_BYTES = 16 * 1024 * 1024;
/** `mimeType` of directory resources (`resources/directory/read`). */
export const DIRECTORY_MIME_TYPE = "inode/directory";

/** A file of a skill, with the digest and size of its raw bytes. */
export interface SkillResource {
	uri: string;
	/** `sha256:` and 64 lowercase hex characters. */
	digest: string;
	size: number;
}

/** The `SKILL.md` frontmatter of a skill, verbatim. */
export interface SkillFrontmatter {
	name: string;
	description: string;
	[key: string]: unknown;
}

/** The entry for one skill, as `skills/list` and `skills/get` return it. */
export interface Skill {
	/** URI of the skill's `SKILL.md`. */
	uri: string;
	frontmatter: SkillFrontmatter;
	/** Every file of the skill, or `"dynamic"` for generated content without stable digests. */
	resources: SkillResource[] | "dynamic";
	_meta?: Record<string, unknown>;
}

/** What the server declared for the extension, or undefined when it did not declare it. */
export interface SkillsSupport {
	/** The server implements `resources/directory/read`. */
	directoryRead: boolean;
}

/** One page of `resources/directory/read`: the direct children of a directory resource. */
export interface ReadResourceDirectoryResult {
	resources: Resource[];
	nextCursor?: string;
}

/** Outcome of checking a read file against its manifest entry. */
export type SkillFileVerification =
	| { kind: "verified"; bytes: Uint8Array }
	| { kind: "size-mismatch"; expected: number; actual: number }
	| { kind: "digest-mismatch"; expected: string; actual: string };

/**
 * Whether the server declared the skills extension, and its settings. The extension needs the
 * `resources` capability, since skill files are resources; a declaration without it is ignored.
 */
export function skillsSupport(capabilities: ServerCapabilities | undefined): SkillsSupport | undefined {
	const declared = capabilities?.extensions?.[SKILLS_EXTENSION];
	if (!declared || capabilities?.resources === undefined) return undefined;
	return { directoryRead: declared.directoryRead === true };
}

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
/** Agent Skills naming rules: lowercase letters, digits, and single hyphens, at most 64 characters. */
const SKILL_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9]|-(?!-))*$/;
const MAX_SKILL_NAME_LENGTH = 64;
const SKILL_FILE = "SKILL.md";

/** The URI of a skill's root directory: its `SKILL.md` URI without `/SKILL.md`. */
export function skillRootUri(skillUri: string): string {
	return skillUri.slice(0, -(SKILL_FILE.length + 1));
}

/** The skill's path under its scheme (`acme/billing/refunds` in `skill://acme/billing/refunds/SKILL.md`). */
export function skillPath(skillUri: string): string {
	const root = skillRootUri(skillUri);
	const scheme = root.indexOf("://");
	return scheme === -1 ? root : root.slice(scheme + 3);
}

/** A file's path relative to the skill root, or undefined when the URI is not inside the skill. */
export function skillFilePath(skillUri: string, fileUri: string): string | undefined {
	const prefix = `${skillRootUri(skillUri)}/`;
	if (!fileUri.startsWith(prefix)) return undefined;
	const path = fileUri.slice(prefix.length);
	const segments = path.split("/");
	if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;
	return path;
}

/**
 * Resolve a relative reference inside a skill (`references/GUIDE.md`) against the skill root, as a
 * filesystem path would. Undefined when it leaves the skill or is absolute.
 */
export function resolveSkillReference(skillUri: string, reference: string): string | undefined {
	if (reference.includes("://") || reference.startsWith("/")) return undefined;
	const segments: string[] = [];
	for (const segment of reference.split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			if (segments.length === 0) return undefined;
			segments.pop();
			continue;
		}
		segments.push(segment);
	}
	if (segments.length === 0) return undefined;
	return `${skillRootUri(skillUri)}/${segments.join("/")}`;
}

/**
 * Check a skill entry from the wire. Throws with the reason when it is malformed: the `uri` must name a
 * `SKILL.md` whose parent directory is the skill's `name`, and an array `resources` must list every
 * file inside the skill once, `SKILL.md` included, with valid digests and sizes.
 */
export function validateSkill(value: unknown): Skill {
	if (!isObject(value)) throw new Error("skill entry is not an object");
	const { uri, frontmatter, resources } = value;
	if (typeof uri !== "string" || !uri.endsWith(`/${SKILL_FILE}`)) {
		throw new Error(`skill uri must name a ${SKILL_FILE}`);
	}
	if (!isObject(frontmatter) || typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") {
		throw new Error(`skill ${uri} has no frontmatter name and description`);
	}
	const name = frontmatter.name;
	if (name.length > MAX_SKILL_NAME_LENGTH || !SKILL_NAME_PATTERN.test(name)) {
		throw new Error(`skill ${uri} has an invalid name: ${name}`);
	}
	const path = skillPath(uri);
	if (path.split("/").at(-1) !== name) {
		throw new Error(`skill ${uri} is not in a directory named after the skill (${name})`);
	}
	if (value._meta !== undefined && !isObject(value._meta)) throw new Error(`skill ${uri} has invalid _meta`);
	if (resources === "dynamic") return value as unknown as Skill;
	if (!Array.isArray(resources)) throw new Error(`skill ${uri} has no resources`);
	const seen = new Set<string>();
	for (const resource of resources) {
		if (
			!isObject(resource) ||
			typeof resource.uri !== "string" ||
			typeof resource.digest !== "string" ||
			!DIGEST_PATTERN.test(resource.digest) ||
			typeof resource.size !== "number" ||
			!Number.isSafeInteger(resource.size) ||
			resource.size < 0
		) {
			throw new Error(`skill ${uri} has an invalid resource entry`);
		}
		if (resource.uri !== uri && skillFilePath(uri, resource.uri) === undefined) {
			throw new Error(`skill ${uri} lists a file outside the skill: ${resource.uri}`);
		}
		if (seen.has(resource.uri)) throw new Error(`skill ${uri} lists ${resource.uri} twice`);
		seen.add(resource.uri);
	}
	if (!seen.has(uri)) throw new Error(`skill ${uri} does not list its ${SKILL_FILE}`);
	return value as unknown as Skill;
}

/** Why a host need not load the skill under the extension's limits, checked from the entry alone. */
export function skillLimitProblem(skill: Skill): string | undefined {
	if (skill.resources === "dynamic") return undefined;
	if (skill.resources.length > MAX_SKILL_RESOURCES) {
		return `skill has ${skill.resources.length} files, more than ${MAX_SKILL_RESOURCES}`;
	}
	const total = skill.resources.reduce((sum, resource) => sum + resource.size, 0);
	if (total > MAX_SKILL_BYTES) return `skill has ${total} bytes, more than ${MAX_SKILL_BYTES}`;
	return undefined;
}

/** The raw bytes of read resource contents: UTF-8 of `text`, decoded base64 of `blob`. */
export function resourceContentBytes(contents: TextResourceContents | BlobResourceContents): Uint8Array {
	// MCP's resource contents are an untagged wire union: `text` or `blob` tells them apart.
	if ("text" in contents) return new TextEncoder().encode(contents.text);
	const binary = atob(contents.blob);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

/** `sha256:{hex}` of `bytes`. */
export async function sha256Digest(bytes: Uint8Array): Promise<string> {
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
	let hex = "";
	for (const byte of hash) hex += byte.toString(16).padStart(2, "0");
	return `sha256:${hex}`;
}

/** Check read bytes against the manifest entry: the size first, then the digest. */
export async function verifySkillFile(bytes: Uint8Array, resource: SkillResource): Promise<SkillFileVerification> {
	if (bytes.byteLength !== resource.size) {
		return { kind: "size-mismatch", expected: resource.size, actual: bytes.byteLength };
	}
	const digest = await sha256Digest(bytes);
	if (digest !== resource.digest) return { kind: "digest-mismatch", expected: resource.digest, actual: digest };
	return { kind: "verified", bytes };
}
