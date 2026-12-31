import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { PluginComposerApi, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { JSDOM } from "jsdom";
import { createElement } from "react";
import { SUGGESTION_CHANGED } from "../shared.ts";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost" });
for (const name of ["window", "document", "navigator", "localStorage", "HTMLElement", "MutationObserver", "Node"] as const) {
	Object.defineProperty(globalThis, name, { configurable: true, value: dom.window[name] });
}
// jsdom has no layout, so nothing to observe.
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};

// jsdom has no media queries. The plugin asks only whether the main pointer is a finger.
let touchScreen = false;
dom.window.matchMedia = () =>
	({ matches: touchScreen, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;

const app = await loadPluginApp(() => import("../app.tsx"));
const { Suggestions } = await import("../app.tsx");
const { useComposer } = await import("@get-bb/plugin-sdk/app");
const scope = { kind: "thread", threadId: "a" } as const;
const EMPTY_REASON = "Type a message first.";

/**
 * The cards in an empty composer. The SDK harness derives the blocked state from
 * the live draft, but bb updates it only when it renders, so the test sets it.
 */
async function renderCards(cardClick: "insert" | "send", prefillThread?: string) {
	let blockedReason: string | null = EMPTY_REASON;
	const cardScope = prefillThread ? { ...scope, threadId: prefillThread } : scope;
	const thread = { id: cardScope.threadId, hasPendingInteraction: false };
	const slot = renderSlot(
		app.composerCustomizations[0]!.banners![0]!,
		{},
		{
			composer: {
				scope: cardScope,
				get submittingBlockedReason() {
					return blockedReason;
				},
			},
			sidebarThreads: { threads: [thread as PluginSidebarThread] },
			settings: { display: prefillThread ? "both" : "cards", cardClick, prefillBest: Boolean(prefillThread) },
			rpc: {
				suggestion_get: () => ({
					suggestion: { threadId: thread.id, texts: ["Run the tests"], createdAt: "2026-01-01T00:00:00.000Z" },
				}),
			},
		},
	);
	const card = await waitFor(() => {
		const button = slot.container.querySelector<HTMLElement>("button[title]");
		assert.ok(button);
		return button;
	});
	return {
		composer: slot.inspection.composer,
		card,
		/** Types into an editor beside the banner, as in bb. True when the plugin took the input. */
		async type(data: string, options: InputEventInit = {}) {
			const editor = document.createElement("div");
			editor.setAttribute("contenteditable", "true");
			slot.container.append(editor);
			const event = new dom.window.InputEvent("beforeinput", {
				inputType: "insertText",
				data,
				bubbles: true,
				cancelable: true,
				...options,
			});
			await act(async () => void editor.dispatchEvent(event));
			editor.remove();
			return event.defaultPrevented;
		},
		click: () => act(async () => void fireEvent.click(card)),
		async setPending(value: boolean) {
			thread.hasPendingInteraction = value;
			await slot.behavior.setComposerScope(cardScope);
		},
		async setBlocked(reason: string | null) {
			blockedReason = reason;
			// Setting the scope, even to the same one, is what re-renders the composer.
			await slot.behavior.setComposerScope(cardScope);
		},
		setText: (text: string) => slot.behavior.setComposerText(text),
		unmount: () => slot.lifecycle.unmount(),
	};
}

test("opening an idle thread with a question checks stored suggestions without displaying them", async () => {
	const thread = { id: scope.threadId, hasPendingInteraction: true };
	let checked = false;
	const slot = renderSlot(app.composerCustomizations[0]!.banners![0]!, {}, {
		composer: { scope },
		sidebarThreads: { threads: [thread as PluginSidebarThread] },
		rpc: {
			suggestion_get: () => {
				checked = true;
				return { suggestion: { threadId: thread.id, texts: ["Stale suggestion"], createdAt: "2026-01-01T00:00:00.000Z" } };
			},
		},
	});
	try {
		await waitFor(() => assert.equal(checked, true));
		assert.equal(slot.container.querySelector("button[title]"), null);
	} finally {
		slot.lifecycle.unmount();
	}
});

test("a pending interaction hides cards and releases the touch shortcut", async () => {
	touchScreen = true;
	const { card, type, setPending, unmount } = await renderCards("insert");
	try {
		await setPending(true);
		assert.equal(card.isConnected, false);
		assert.equal(await type(" "), false);
	} finally {
		touchScreen = false;
		unmount();
	}
});

test("a pending interaction cancels a queued click without sending the draft later", async () => {
	const { composer, click, setPending, setBlocked, unmount } = await renderCards("send");
	try {
		await click();
		await setPending(true);
		await setPending(false);
		await setBlocked(null);
		assert.equal(composer.submits.length, 0);
		assert.equal(composer.text, "Run the tests");
	} finally {
		unmount();
	}
});

test("a pending interaction clears only the plugin's unedited prefill", async () => {
	for (const edit of ["", "Run the tests on Linux"]) {
		const { composer, setPending, setText, unmount } = await renderCards("insert", edit ? "edited" : "untouched");
		try {
			assert.equal(composer.text, "Run the tests");
			if (edit) await setText(edit);
			await setPending(true);
			assert.equal(composer.text, edit);
		} finally {
			unmount();
		}
	}
});

test("a clicked card is sent once bb has rendered its text", async () => {
	const { composer, click, setBlocked, unmount } = await renderCards("send");
	try {
		await click();
		assert.equal(composer.text, "Run the tests");
		assert.equal(composer.submits.length, 0);
		await setBlocked(null);
		assert.equal(composer.submits.length, 1);
		assert.equal(composer.text, "");
	} finally {
		unmount();
	}
});

test("a clicked card that stays blocked is left in the draft and not sent later", async () => {
	const { composer, click, setBlocked, unmount } = await renderCards("send");
	mock.timers.enable({ apis: ["setTimeout"] });
	try {
		await click();
		await setBlocked("Finish voice input first.");
		// Just before a cleared draft offers the suggestion to Tab again.
		await act(async () => mock.timers.tick(299));
		assert.equal(composer.focusCount, 1);
		await setBlocked(null);
		assert.equal(composer.submits.length, 0);
		assert.equal(composer.text, "Run the tests");
	} finally {
		mock.timers.reset();
		unmount();
	}
});

test("with cardClick set to insert, a clicked card is not sent", async () => {
	const { composer, click, setBlocked, unmount } = await renderCards("insert");
	try {
		await click();
		await setBlocked(null);
		assert.equal(composer.text, "Run the tests");
		assert.equal(composer.focusCount, 1);
		assert.equal(composer.submits.length, 0);
	} finally {
		unmount();
	}
});

test("on a touch screen, Space in the empty composer inserts the best suggestion", async () => {
	touchScreen = true;
	const { composer, card, type, unmount } = await renderCards("send");
	try {
		assert.match(card.textContent ?? "", /␣$/);
		assert.equal(await type("a"), false);
		assert.equal(await type(" ", { isComposing: true }), false);
		assert.equal(composer.text, "");
		assert.equal(await type(" "), true);
		assert.equal(composer.text, "Run the tests");
		assert.equal(composer.submits.length, 0);
		// The draft has text, so the next space is an ordinary one.
		assert.equal(await type(" "), false);
		assert.equal(composer.text, "Run the tests");
	} finally {
		touchScreen = false;
		unmount();
	}
});

test("on a touch screen, Space after typed whitespace is an ordinary space", async () => {
	touchScreen = true;
	const { composer, card, type, setText, unmount } = await renderCards("insert");
	try {
		await setText("\n");
		assert.equal(await type(" "), false);
		assert.equal(composer.text, "\n");
		assert.equal(card.textContent, "Run the tests");
	} finally {
		touchScreen = false;
		unmount();
	}
});

test("without a touch screen, Space types a space and the card shows Tab", async () => {
	const { composer, card, type, unmount } = await renderCards("insert");
	try {
		assert.match(card.textContent ?? "", /Tab ↹$/);
		assert.equal(await type(" "), false);
		assert.equal(composer.text, "");
	} finally {
		unmount();
	}
});

/** Cards for a thread whose server state the test changes without a realtime signal reaching the app. */
async function renderThread() {
	const old = { threadId: "a", texts: ["Start session 1"], createdAt: "2026-01-01T00:00:00.000Z" };
	const server: { suggestion: typeof old | null; isFailing: boolean; gate: Promise<void> | null } = { suggestion: old, isFailing: false, gate: null };
	let isRunning = false;
	// The SDK harness reads isRunning once, so the test overrides it on the composer it passes down.
	const component = () => {
		const composer = Object.create(useComposer(), { isRunning: { value: isRunning } }) as PluginComposerApi;
		return createElement(Suggestions, { threadId: "a", composer });
	};
	const slot = renderSlot(
		{ ...app.composerCustomizations[0]!.banners![0]!, component },
		{},
		{
			composer: { scope },
			settings: { display: "cards", cardClick: "insert", prefillBest: false },
			rpc: {
				suggestion_get: async () => {
					if (server.isFailing) throw new Error("offline");
					const { suggestion } = server;
					await server.gate;
					return { suggestion };
				},
				suggestion_dismiss: () => ({ dismissed: true }),
			},
		},
	);
	const cards = () => Array.from(slot.container.querySelectorAll("button[title]"), (card) => card.firstChild?.textContent);
	await waitFor(() => assert.deepEqual(cards(), ["Start session 1"]));
	return {
		server,
		cards,
		async setRunning(value: boolean) {
			isRunning = value;
			await slot.behavior.setComposerScope(scope);
		},
		/** Holds the answers of the reads made until the next call; the returned function lets them through. */
		holdReads() {
			let release = () => {};
			server.gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			return () => act(async () => release());
		},
		signal: () => slot.behavior.emitRealtime(SUGGESTION_CHANGED, { threadId: "a" }),
		dismiss: () => act(async () => void fireEvent.click(slot.container.querySelector('[aria-label="Dismiss suggestions"]')!)),
		setConnection: slot.behavior.setRealtimeConnectionState,
		unmount: () => slot.lifecycle.unmount(),
	};
}

test("a turn drops the old suggestion when the signal is lost and the read fails", async () => {
	const { server, cards, setRunning, unmount } = await renderThread();
	try {
		server.isFailing = true;
		await setRunning(true);
		await setRunning(false);
		assert.deepEqual(cards(), []);
	} finally {
		unmount();
	}
});

test("the end of a turn reads the suggestion again", async () => {
	const { server, cards, setRunning, unmount } = await renderThread();
	try {
		await setRunning(true);
		server.suggestion = { threadId: "a", texts: ["Show the counters"], createdAt: "2026-01-01T00:01:00.000Z" };
		await setRunning(false);
		await waitFor(() => assert.deepEqual(cards(), ["Show the counters"]));
	} finally {
		unmount();
	}
});

test("a reconnection reads the suggestion again", async () => {
	const { server, cards, setConnection, unmount } = await renderThread();
	try {
		await setConnection("reconnecting");
		server.suggestion = null;
		await setConnection("connected");
		await waitFor(() => assert.deepEqual(cards(), []));
	} finally {
		unmount();
	}
});

test("a late answer does not replace a newer one", async () => {
	const { server, cards, setRunning, holdReads, signal, unmount } = await renderThread();
	try {
		await setRunning(true);
		server.suggestion = null;
		const release = holdReads();
		await setRunning(false);
		server.gate = null;
		server.suggestion = { threadId: "a", texts: ["Show the counters"], createdAt: "2026-01-01T00:01:00.000Z" };
		await signal();
		await waitFor(() => assert.deepEqual(cards(), ["Show the counters"]));
		await release();
		assert.deepEqual(cards(), ["Show the counters"]);
	} finally {
		unmount();
	}
});

test("a late answer does not bring back dismissed cards", async () => {
	const { cards, setConnection, holdReads, dismiss, unmount } = await renderThread();
	try {
		const release = holdReads();
		await setConnection("reconnecting");
		await dismiss();
		assert.deepEqual(cards(), []);
		await release();
		assert.deepEqual(cards(), []);
	} finally {
		unmount();
	}
});
