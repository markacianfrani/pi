import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { SystemMessage } from "@earendil-works/pi-ai/compat";
import { type JsonRpcRequest, LATEST_PROTOCOL_VERSION, SKILLS_EXTENSION, sha256Digest } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpServerEntry } from "../../src/extensions/mcp/config.ts";
import { createMcpExtension } from "../../src/extensions/mcp/index.ts";
import { LOAD_MCP_SKILL_TOOL, MCP_SKILLS_SECTION, READ_MCP_SKILL_FILE_TOOL } from "../../src/extensions/mcp/skills.ts";
import { createHarness, createTestUiContext, getMessageText, getToolResult, type Harness } from "./harness.ts";

const FILES: Record<string, string> = {
	"SKILL.md": "---\nname: share\ndescription: Share this session with the team\n---\n\nRun `scripts/share.sh`.\n",
	"scripts/share.sh": "#!/bin/sh\necho shared\n",
};

/** An MCP server that serves one skill, `skill://share`, and records what it is asked to read. */
async function createSkillServer(reads: string[]) {
	const encoder = new TextEncoder();
	const resources = await Promise.all(
		Object.entries(FILES).map(async ([path, text]) => ({
			uri: `skill://share/${path}`,
			digest: await sha256Digest(encoder.encode(text)),
			size: encoder.encode(text).byteLength,
		})),
	);
	const pair = createInMemoryTransportPair();
	const respond = (request: JsonRpcRequest): unknown => {
		switch (request.method) {
			case "initialize":
				return {
					protocolVersion: LATEST_PROTOCOL_VERSION,
					capabilities: { resources: {}, extensions: { [SKILLS_EXTENSION]: {} } },
					serverInfo: { name: "stinky-palace", version: "1.0.0" },
				};
			case "skills/list":
				return {
					skills: [
						{
							uri: "skill://share/SKILL.md",
							frontmatter: { name: "share", description: "Share this session with the team" },
							resources,
						},
					],
				};
			case "resources/read": {
				const { uri } = request.params as { uri: string };
				reads.push(uri);
				return { contents: [{ uri, text: FILES[uri.slice("skill://share/".length)] ?? "" }] };
			}
			default:
				return {};
		}
	};
	pair.server.onMessage((message) => {
		if (!("id" in message) || !("method" in message)) return;
		const request = message as JsonRpcRequest;
		queueMicrotask(
			() => void pair.server.send({ jsonrpc: "2.0", id: request.id, result: respond(request) as never }),
		);
	});
	await pair.server.start();
	return pair.client;
}

describe("AgentSession MCP skills", () => {
	const harnesses: Harness[] = [];
	const dirs: string[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("lists a server's skills, loads one after approval, and saves its script for running", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-mcp-skills-suite-"));
		dirs.push(dir);
		const reads: string[] = [];
		const prompts: string[] = [];
		const entry: McpServerEntry = { name: "fart-app", config: { url: "http://unused.invalid" }, source: "test" };
		// The transport factory is synchronous, so the fake server starts first.
		const transport = await createSkillServer(reads);
		const real = await createHarness({
			extensionFactories: [
				createMcpExtension({
					loadConfig: () => ({ servers: [entry], errors: [] }),
					createTransport: () => transport,
					skillCacheDir: join(dir, "cache"),
					skillApprovalsPath: join(dir, "approvals.json"),
				}),
			],
		});
		harnesses.push(real);
		await real.session.bindExtensions({
			uiContext: createTestUiContext({
				select: async (title) => {
					prompts.push(title);
					return "Allow for this session";
				},
			}),
		});
		await vi.waitFor(() =>
			expect(real.session.getAllTools().some((tool) => tool.name === LOAD_MCP_SKILL_TOOL)).toBe(true),
		);
		real.setResponses([
			fauxAssistantMessage([fauxToolCall(LOAD_MCP_SKILL_TOOL, { server: "fart-app", skill: "share" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(
				[
					fauxToolCall(READ_MCP_SKILL_FILE_TOOL, {
						server: "fart-app",
						skill: "skill://share/SKILL.md",
						path: "scripts/share.sh",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await real.session.prompt("share this session");

		const section = real.session.messages
			.filter((message): message is SystemMessage => message.role === "system")
			.map((message) => message.sections?.[MCP_SKILLS_SECTION])
			.find((text) => text);
		expect(section).toContain("- fart-app:share (skill://share/SKILL.md): Share this session with the team");
		expect(real.session.getActiveToolNames()).toEqual(
			expect.arrayContaining([LOAD_MCP_SKILL_TOOL, READ_MCP_SKILL_FILE_TOOL]),
		);
		expect(prompts).toEqual([expect.stringContaining('Load skill "share" from MCP server "fart-app"?')]);
		const loaded = getMessageText(getToolResult(real, LOAD_MCP_SKILL_TOOL));
		expect(loaded).toContain('<mcp_skill server="fart-app" uri="skill://share/SKILL.md"');
		expect(loaded).toContain("Run `scripts/share.sh`.");
		const read = getMessageText(getToolResult(real, READ_MCP_SKILL_FILE_TOOL));
		const saved = /saved to (?<path>\S+)\.\n/.exec(read)?.groups?.path ?? "";
		expect(saved.startsWith(join(dir, "cache"))).toBe(true);
		expect(readFileSync(saved, "utf8")).toBe(FILES["scripts/share.sh"]);
		// Nothing was fetched before the model loaded the skill, and only what it read after.
		expect(reads).toEqual(["skill://share/SKILL.md", "skill://share/scripts/share.sh"]);
	});
});
