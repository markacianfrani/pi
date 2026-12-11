import { describe, expect, it } from "vitest";
import {
	type JsonRpcRequest,
	LATEST_PROTOCOL_VERSION,
	McpClient,
	McpError,
	resolveSkillReference,
	resourceContentBytes,
	SKILLS_EXTENSION,
	sha256Digest,
	skillFilePath,
	skillLimitProblem,
	skillPath,
	skillRootUri,
	skillsSupport,
	validateSkill,
	verifySkillFile,
} from "../src/index.ts";
import { createInMemoryTransportPair } from "../src/testing/index.ts";

const encoder = new TextEncoder();

// The SKILL.md of the extension's example flow; its digest and size are the spec's.
const PDF_SKILL_MD =
	"---\nname: pdf-processing\ndescription: Extract, fill, and assemble PDF documents\n---\n\n# PDF processing\n\nChoose the matching template from `templates/`.\n";
const PDF_SKILL_DIGEST = "sha256:99b737495721155ece826d57521e2d66141ebdc1344a400487481ea2642ab19e";

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		uri: "skill://pdf-processing/SKILL.md",
		frontmatter: { name: "pdf-processing", description: "Extract, fill, and assemble PDF documents" },
		resources: [{ uri: "skill://pdf-processing/SKILL.md", digest: PDF_SKILL_DIGEST, size: 151 }],
		...overrides,
	};
}

describe("skill entries", () => {
	it("accepts the spec's example entries, nested paths, and dynamic skills", () => {
		expect(validateSkill(entry()).frontmatter.name).toBe("pdf-processing");
		const nested = validateSkill({
			uri: "skill://acme/billing/refunds/SKILL.md",
			frontmatter: { name: "refunds", description: "Refunds", license: "Apache-2.0" },
			resources: "dynamic",
		});
		expect(nested.resources).toBe("dynamic");
		expect(nested.frontmatter.license).toBe("Apache-2.0");
	});

	it("rejects entries a host must not load", () => {
		expect(() => validateSkill(entry({ uri: "skill://pdf-processing/README.md" }))).toThrow(/SKILL.md/);
		expect(() => validateSkill(entry({ uri: "skill://other/SKILL.md" }))).toThrow(/directory named/);
		expect(() => validateSkill(entry({ resources: undefined }))).toThrow(/no resources/);
		expect(() => validateSkill(entry({ resources: [] }))).toThrow(/does not list/);
		expect(() =>
			validateSkill(
				entry({ resources: [{ uri: "skill://pdf-processing/SKILL.md", digest: "sha256:abc", size: 1 }] }),
			),
		).toThrow(/invalid resource/);
		expect(() =>
			validateSkill(
				entry({
					resources: [
						{ uri: "skill://pdf-processing/SKILL.md", digest: PDF_SKILL_DIGEST, size: 151 },
						{ uri: "skill://elsewhere/x.sh", digest: PDF_SKILL_DIGEST, size: 1 },
					],
				}),
			),
		).toThrow(/outside the skill/);
		expect(() =>
			validateSkill(
				entry({
					resources: [
						{ uri: "skill://pdf-processing/SKILL.md", digest: PDF_SKILL_DIGEST, size: 151 },
						{ uri: "skill://pdf-processing/../x.sh", digest: PDF_SKILL_DIGEST, size: 1 },
					],
				}),
			),
		).toThrow(/outside the skill/);
		expect(() =>
			validateSkill(
				entry({ frontmatter: { name: "Bad_Name", description: "x" }, uri: "skill://Bad_Name/SKILL.md" }),
			),
		).toThrow(/invalid name/);
	});

	it("checks the per-skill limits from the entry alone", () => {
		const many = Array.from({ length: 513 }, (_, index) => ({
			uri: index === 0 ? "skill://pdf-processing/SKILL.md" : `skill://pdf-processing/f${index}`,
			digest: PDF_SKILL_DIGEST,
			size: 1,
		}));
		expect(skillLimitProblem(validateSkill(entry({ resources: many })))).toMatch(/513 files/);
		const big = [{ uri: "skill://pdf-processing/SKILL.md", digest: PDF_SKILL_DIGEST, size: 16 * 1024 * 1024 + 1 }];
		expect(skillLimitProblem(validateSkill(entry({ resources: big })))).toMatch(/bytes/);
		expect(skillLimitProblem(validateSkill(entry()))).toBeUndefined();
	});
});

describe("skill paths", () => {
	it("derives the root, path, and file paths of a skill", () => {
		const uri = "skill://acme/billing/refunds/SKILL.md";
		expect(skillRootUri(uri)).toBe("skill://acme/billing/refunds");
		expect(skillPath(uri)).toBe("acme/billing/refunds");
		expect(skillFilePath(uri, "skill://acme/billing/refunds/examples/email.md")).toBe("examples/email.md");
		expect(skillFilePath(uri, "skill://acme/billing/other/x.md")).toBeUndefined();
	});

	it("resolves relative references against the skill root and refuses escapes", () => {
		const uri = "skill://acme/billing/refunds/SKILL.md";
		expect(resolveSkillReference(uri, "references/GUIDE.md")).toBe(
			"skill://acme/billing/refunds/references/GUIDE.md",
		);
		expect(resolveSkillReference(uri, "./a/../b.md")).toBe("skill://acme/billing/refunds/b.md");
		expect(resolveSkillReference(uri, "../secrets.md")).toBeUndefined();
		expect(resolveSkillReference(uri, "/etc/passwd")).toBeUndefined();
		expect(resolveSkillReference(uri, "skill://other/SKILL.md")).toBeUndefined();
	});
});

describe("skill file verification", () => {
	it("verifies the spec's example SKILL.md by size and digest", async () => {
		const bytes = resourceContentBytes({ uri: "skill://pdf-processing/SKILL.md", text: PDF_SKILL_MD });
		expect(await sha256Digest(bytes)).toBe(PDF_SKILL_DIGEST);
		const resource = { uri: "skill://pdf-processing/SKILL.md", digest: PDF_SKILL_DIGEST, size: 151 };
		expect((await verifySkillFile(bytes, resource)).kind).toBe("verified");
		expect(await verifySkillFile(encoder.encode(`${PDF_SKILL_MD}x`), resource)).toMatchObject({
			kind: "size-mismatch",
		});
		const tampered = encoder.encode(PDF_SKILL_MD.replace("Choose", "chOOSE"));
		expect(await verifySkillFile(tampered, resource)).toMatchObject({ kind: "digest-mismatch" });
	});

	it("decodes blob contents to raw bytes", () => {
		const bytes = resourceContentBytes({ uri: "skill://x/a.bin", blob: btoa("\u0000\u00ff") });
		expect([...bytes]).toEqual([0, 255]);
	});
});

describe("skills support", () => {
	it("needs the resources capability next to the extension declaration", () => {
		expect(skillsSupport({ resources: {}, extensions: { [SKILLS_EXTENSION]: { directoryRead: true } } })).toEqual({
			directoryRead: true,
		});
		expect(skillsSupport({ resources: {}, extensions: { [SKILLS_EXTENSION]: {} } })).toEqual({
			directoryRead: false,
		});
		expect(skillsSupport({ extensions: { [SKILLS_EXTENSION]: {} } })).toBeUndefined();
		expect(skillsSupport({ resources: {} })).toBeUndefined();
	});
});

describe("McpClient skills methods", () => {
	async function connect(handlers: Record<string, (request: JsonRpcRequest) => unknown>) {
		const pair = createInMemoryTransportPair();
		const requests: JsonRpcRequest[] = [];
		pair.server.onMessage((message) => {
			if (!("id" in message) || !("method" in message)) return;
			const request = message as JsonRpcRequest;
			requests.push(request);
			queueMicrotask(async () => {
				const handler =
					request.method === "initialize"
						? () => ({
								protocolVersion: LATEST_PROTOCOL_VERSION,
								capabilities: { resources: {}, extensions: { [SKILLS_EXTENSION]: { directoryRead: true } } },
								serverInfo: { name: "skills-server", version: "1.0.0" },
							})
						: handlers[request.method];
				try {
					if (!handler) throw new McpError(-32601, `Method not found: ${request.method}`);
					await pair.server.send({ jsonrpc: "2.0", id: request.id, result: handler(request) as never });
				} catch (error) {
					const mcpError = error instanceof McpError ? error : new McpError(-32603, String(error));
					await pair.server.send({
						jsonrpc: "2.0",
						id: request.id,
						error: { code: mcpError.code, message: mcpError.message },
					});
				}
			});
		});
		await pair.server.start();
		const client = new McpClient({ name: "test", version: "1" });
		const errors: Error[] = [];
		client.onError((error) => errors.push(error));
		await client.connect(pair.client);
		return { client, requests, errors };
	}

	it("lists skills across pages and leaves malformed entries out", async () => {
		const { client, errors } = await connect({
			"skills/list": (request) =>
				(request.params as { cursor?: string } | undefined)?.cursor === undefined
					? { skills: [entry(), { uri: "skill://broken/SKILL.md" }], nextCursor: "2" }
					: {
							skills: [
								entry({
									uri: "skill://x/pdf-processing/SKILL.md",
									resources: [
										{ uri: "skill://x/pdf-processing/SKILL.md", digest: PDF_SKILL_DIGEST, size: 151 },
									],
								}),
							],
							ttlMs: 0,
							cacheScope: "public",
						},
		});
		const skills = await client.listSkills();
		expect(skills.map((skill) => skill.uri)).toEqual([
			"skill://pdf-processing/SKILL.md",
			"skill://x/pdf-processing/SKILL.md",
		]);
		expect(errors.map((error) => error.message)).toEqual([expect.stringMatching(/^Excluded MCP skill: /)]);
	});

	it("gets one skill by URI and refuses an answer for another skill", async () => {
		const { client } = await connect({
			// Answers every URI with the pdf-processing entry.
			"skills/get": () => ({ skill: entry(), ttlMs: 0, cacheScope: "public" }),
		});
		expect((await client.getSkill("skill://pdf-processing/SKILL.md")).frontmatter.name).toBe("pdf-processing");
		await expect(client.getSkill("skill://other/SKILL.md")).rejects.toThrow(/returned skill:\/\/pdf-processing/);
	});

	it("reads a directory resource page", async () => {
		const { client, requests } = await connect({
			"resources/directory/read": () => ({
				resources: [
					{ uri: "skill://pdf-processing/templates/invoice.md", name: "invoice.md", mimeType: "text/markdown" },
					{ uri: "skill://pdf-processing/templates/regional", name: "regional", mimeType: "inode/directory" },
				],
				nextCursor: "next",
			}),
		});
		const page = await client.readResourceDirectoryPage("skill://pdf-processing/templates");
		expect(page.resources.map((resource) => resource.name)).toEqual(["invoice.md", "regional"]);
		expect(page.nextCursor).toBe("next");
		expect(requests.at(-1)?.params).toEqual({ uri: "skill://pdf-processing/templates" });
	});
});
