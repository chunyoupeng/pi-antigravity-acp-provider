import type { ExtensionAPI, ExtensionContext, InputEvent, InputEventResult } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import antigravityAcpExtension from "../extensions/index.js";
import { PROVIDER_ID } from "../src/models.js";

function inputHarness() {
	const sendUserMessage = vi.fn<ExtensionAPI["sendUserMessage"]>();
	let input!: (event: InputEvent, ctx: ExtensionContext) => InputEventResult | void;
	antigravityAcpExtension({
		on(event: string, handler: typeof input) {
			if (event === "input") input = handler;
		},
		sendUserMessage,
		registerProvider: vi.fn(),
		registerTool: vi.fn(),
		registerCommand: vi.fn(),
		registerEntryRenderer: vi.fn(),
	} as unknown as ExtensionAPI);
	return {
		sendUserMessage,
		submit(event: Partial<InputEvent>, provider = PROVIDER_ID) {
			return input({ type: "input", source: "interactive", text: "next", ...event }, { model: { provider } } as ExtensionContext);
		},
	};
}

describe("ACP steering", () => {
	it("requeues a steer once as a follow-up, preserving images and template expansion", () => {
		const { submit, sendUserMessage } = inputHarness();
		const images = [{ type: "image" as const, data: "AQ==", mimeType: "image/png" }];
		expect(submit({ streamingBehavior: "steer", images })).toEqual({ action: "handled" });
		expect(submit({ streamingBehavior: "followUp", source: "extension", images })).toBeUndefined();
		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(
			[{ type: "text", text: "next" }, ...images],
			{ deliverAs: "followUp", expandPromptTemplates: true },
		);
	});

	it.each(["rpc", "extension"] as const)("routes %s steering without enabling commands for extension text", (source) => {
		const { submit, sendUserMessage } = inputHarness();
		expect(submit({ source, streamingBehavior: "steer" })).toEqual({ action: "handled" });
		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith("next", {
			deliverAs: "followUp", expandPromptTemplates: source === "rpc",
		});
	});

	it("leaves idle input, explicit follow-ups and other providers alone", () => {
		const { submit, sendUserMessage } = inputHarness();
		expect(submit({})).toBeUndefined();
		expect(submit({ streamingBehavior: "followUp" })).toBeUndefined();
		expect(submit({ streamingBehavior: "steer" }, "other")).toBeUndefined();
		expect(sendUserMessage).not.toHaveBeenCalled();
	});
});
