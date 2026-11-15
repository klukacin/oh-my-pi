import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import { SessionManager } from "../src/session/session-manager";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { RpcClient } from "../src/modes/rpc/rpc-client";
import type { PlanReviewRequestedEvent, PlanReviewResolvedEvent } from "../src/extensibility/extensions/types";
import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

it("keeps native reviews session-owned, recoverable from snapshots and cancelled by host abort", async () => {
	await using temp = await TempDir.create("@rpc-plan-review-");
	const sourceDir = path.resolve(import.meta.dir, "../src");
	const fixture = temp.join("runtime.ts");
	const childFrames = temp.join("child-frames.jsonl");
	await Bun.write(
		fixture,
		`
import { appendFileSync } from "node:fs";
import { createAgentSession, Settings } from ${JSON.stringify(path.join(sourceDir, "sdk.ts"))};
import { runRpcMode } from ${JSON.stringify(path.join(sourceDir, "modes/rpc/rpc-mode.ts"))};
import { resolveLocalRoot } from ${JSON.stringify(path.join(sourceDir, "internal-urls/index.ts"))};
globalThis.fetch = async () => { throw new Error("Offline plan fixture refuses network"); };
const { session } = await createAgentSession({ cwd:process.cwd(), toolNames:[], enableMCP:false, enableLsp:false, disableExtensionDiscovery:true, settings:Settings.isolated({"compaction.enabled":false,"plan.enabled":true}) });
session.sessionManager.appendMessage({ role:"user", content:"Before plan", timestamp:0 });
const local = resolveLocalRoot({getArtifactsDir:()=>session.sessionManager.getArtifactsDir(),getSessionId:()=>session.sessionId});
await Bun.write(local+"/fixture-plan.md", "# Fixture plan\\n\\nNo model call is permitted.\\n");
// Record child dialog frames, and open one from a child started right after /fresh.
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
	const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
	if (text.includes('"subagent"')) appendFileSync(${JSON.stringify(childFrames)}, text);
	return write(chunk, ...rest);
};
const fresh = session.freshSession.bind(session);
session.freshSession = () => {
	const result = fresh();
	session.subagentUIBridge?.createScope({ agentId:"Child", sessionId:"child-session" }).ui.select("Child dialog", ["ok"]).catch(() => {});
	return result;
};
await runRpcMode(session);
`,
	);
	using client = new RpcClient({
		command: () => [process.execPath, fixture],
		cwd: temp.path(),
		env: {
			HOME: temp.join("home"),
			PI_CODING_AGENT_DIR: temp.join("agent"),
			XDG_CONFIG_HOME: temp.join("config"),
			XDG_DATA_HOME: temp.join("data"),
			XDG_CACHE_HOME: temp.join("cache"),
			CI: "true",
			PI_NO_TITLE: "1",
		},
	});
	const events: Array<PlanReviewRequestedEvent | PlanReviewResolvedEvent> = [];
	const unsubscribe = client.onPlanReview(event => events.push(event));
	try {
		await client.start();
		const initial = await client.getState();
		expect(initial.capabilities).toMatchObject({ nativePlanReview: 1 });
		await client.setPlanMode(true);
		expect(await client.openPlanReview()).toBe(true);
		const review = await client.getPendingPlanReview();
		if (!review) throw new Error("Expected pending review");
		expect(review.planContent).toContain("No model call");
		expect(events.some(event => event.type === "plan_review_requested" && event.reviewId === review.reviewId)).toBe(
			true,
		);
		expect((await client.getState()).pendingPlanReview).toEqual(review);
		expect(await client.resolvePlanReview("other-session", review.reviewId, "save")).toBe(false);
		expect(await client.resolvePlanReview(initial.sessionId, "old-review", "save")).toBe(false);
		await client.abort();
		expect(await client.getPendingPlanReview()).toBeNull();
		expect(
			events.some(
				event =>
					event.type === "plan_review_resolved" &&
					event.reviewId === review.reviewId &&
					event.choice === undefined,
			),
		).toBe(true);
		expect(await client.resolvePlanReview(initial.sessionId, review.reviewId, "save")).toBe(false);
		expect(await client.openPlanReview()).toBe(true);
		const reopened = await client.getPendingPlanReview();
		if (!reopened) throw new Error("Expected reopened review");
		expect(reopened.reviewId).not.toBe(review.reviewId);
		const entries = await client.getEntries();
		const anchor = entries.entries.find(entry => entry.type === "message");
		if (!anchor) throw new Error("Expected navigation anchor");
		await client.navigateTree(anchor.id);
		expect(await client.getPendingPlanReview()).toBeNull();
		expect(await client.resolvePlanReview(initial.sessionId, reopened.reviewId, "save")).toBe(false);
		expect((await client.getState()).planMode?.enabled).toBe(false);
		await client.setPlanMode(true);
		expect(await client.openPlanReview()).toBe(true);
		const finalReview = await client.getPendingPlanReview();
		if (!finalReview) throw new Error("Expected final review");
		// /fresh rotates the provider session ID but not the session the review belongs to.
		await client.promptAndWait("/fresh");
		expect((await client.getState()).sessionId).not.toBe(initial.sessionId);
		expect(await client.getPendingPlanReview()).toEqual(finalReview);
		const childFrame = JSON.parse((await Bun.file(childFrames).text()).trim().split("\n").at(-1)!);
		expect(childFrame).toMatchObject({ method: "select", rootSessionId: finalReview.sessionId });
		const identityChanged = Promise.withResolvers<{ sessionId: string; sessionFile: string }>();
		const unlistenIdentity = client.onSessionIdentityChanged(identity => identityChanged.resolve(identity));
		expect(await client.resolvePlanReview(finalReview.sessionId, finalReview.reviewId, "save")).toBe(true);
		const identity = await identityChanged.promise;
		unlistenIdentity();
		expect(identity.sessionId).not.toBe(initial.sessionId);
		expect((await client.getState()).sessionId).toBe(identity.sessionId);
		expect(await Bun.file(identity.sessionFile).exists()).toBe(true);
		expect(client.getStderr()).not.toContain("Offline plan fixture refuses network");
	} finally {
		unsubscribe();
		await client.stop();
	}
});

it.each([
	{ choice: "keep", resume: "constructor" },
	{ choice: "execute", resume: "constructor" },
	{ choice: "keep", resume: "switch_session" },
	{ choice: "execute", resume: "switch_session" },
	{ choice: "draft", resume: "switch_session" },
] as const)(
	"restores $choice plan approval through $resume without injecting unapproved drafts",
	async ({ choice, resume }) => {
		await using temp = await TempDir.create("@rpc-approved-plan-");
		const sourceDir = path.resolve(import.meta.dir, "../src");
		const fixture = temp.join("runtime.ts");
		await Bun.write(
			fixture,
			`
import { createAgentSession, Settings } from ${JSON.stringify(path.join(sourceDir, "sdk.ts"))};
import { runRpcMode } from ${JSON.stringify(path.join(sourceDir, "modes/rpc/rpc-mode.ts"))};
import { resolveLocalRoot } from ${JSON.stringify(path.join(sourceDir, "internal-urls/index.ts"))};
import { createMockModel } from ${JSON.stringify(path.resolve(sourceDir, "../../ai/src/providers/mock.ts"))};
import { createInMemoryAuthStorage } from ${JSON.stringify(path.join(import.meta.dir, "helpers/agent-session-setup.ts"))};
globalThis.fetch = async () => { throw new Error("Offline plan fixture refuses network"); };
const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("anthropic", "test-key");
const { session } = await createAgentSession({ authStorage, cwd:process.cwd(), toolNames:[], enableMCP:false, enableLsp:false, disableExtensionDiscovery:true, settings:Settings.isolated({"compaction.enabled":false}) });
// Approval queues execution; this fixture persists the approval without calling a provider.
session.agent.streamFn = createMockModel({ handler: () => ({ content: ["Resumed"] }) }).stream;
if (process.argv[2] !== "resume") session.prompt = async () => {};
const local = resolveLocalRoot({getArtifactsDir:()=>session.sessionManager.getArtifactsDir(),getSessionId:()=>session.sessionId});
await Bun.write(local+"/fixture-plan.md", "# Approved plan\\n\\nKeep this plan after resume.\\n");
await runRpcMode(session);
`,
		);
		using client = new RpcClient({
			command: () => [process.execPath, fixture],
			cwd: temp.path(),
			env: {
				HOME: temp.join("home"),
				PI_CODING_AGENT_DIR: temp.join("agent"),
				XDG_CONFIG_HOME: temp.join("config"),
				XDG_DATA_HOME: temp.join("data"),
				XDG_CACHE_HOME: temp.join("cache"),
				CI: "true",
				PI_NO_TITLE: "1",
			},
		});
		let sessionFile: string;
		let approvedPath: string;
		try {
			await client.start();
			const initial = await client.getState();
			await client.setPlanMode(true);
			expect(await client.openPlanReview()).toBe(true);
			const review = await client.getPendingPlanReview();
			if (!review) throw new Error("Expected pending review");
			approvedPath = review.planFilePath;
			if (choice === "draft") await client.setPlanMode(false);
			else expect(await client.resolvePlanReview(initial.sessionId, review.reviewId, choice)).toBe(true);
			await client.waitForSettled();
			const state = await client.getState();
			if (!state.sessionFile) throw new Error("Expected persisted session");
			sessionFile = state.sessionFile;
			expect(state.sessionId === initial.sessionId).toBe(choice !== "execute");
		} finally {
			await client.stop();
		}
		if (resume === "switch_session") {
			using switched = new RpcClient({
				command: () => [process.execPath, fixture, "resume"],
				cwd: temp.path(),
				env: {
					HOME: temp.join("home"),
					PI_CODING_AGENT_DIR: temp.join("agent"),
					XDG_CONFIG_HOME: temp.join("config"),
					XDG_DATA_HOME: temp.join("data"),
					XDG_CACHE_HOME: temp.join("cache"),
					CI: "true",
					PI_NO_TITLE: "1",
				},
			});
			try {
				await switched.start();
				await switched.setPlanMode(true);
				await switched.setPlanMode(false);
				const draftFile = (await switched.getState()).sessionFile!;
				await switched.switchSession(sessionFile);
				await switched.promptAndWait("Continue with the approved plan");
				const reference = (await switched.getMessages()).find(
					message => message.role === "custom" && message.customType === "plan-mode-reference",
				);
				if (choice === "draft") expect(reference).toBeUndefined();
				else {
					if (reference?.role !== "custom") throw new Error("Expected approved plan after switch_session");
					expect(reference.content).toContain(approvedPath);
					expect(reference.content).toContain("Keep this plan after resume.");
					await switched.switchSession(draftFile);
					await switched.promptAndWait("Continue with this unapproved draft");
					expect(
						(await switched.getMessages()).find(
							message => message.role === "custom" && message.customType === "plan-mode-reference",
						),
					).toBeUndefined();
				}
			} finally {
				await switched.stop();
			}
			return;
		}
		const manager = await SessionManager.open(sessionFile, temp.path());
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "test-key");
		const resumed = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5"), tools: [], messages: [] },
				streamFn: createMockModel({ handler: () => ({ content: ["Resumed"] }) }).stream,
			}),
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(auth),
		});
		try {
			expect(resumed.getPlanReferencePath()).toBe(approvedPath);
			await resumed.prompt("Continue with the approved plan");
			const reference = resumed.messages.find(
				message => message.role === "custom" && message.customType === "plan-mode-reference",
			);
			if (reference?.role !== "custom") throw new Error("Expected approved plan in resumed context");
			expect(reference.content).toContain(approvedPath);
			expect(reference.content).toContain("Keep this plan after resume.");
		} finally {
			await resumed.dispose();
			auth.close();
		}
	},
);
