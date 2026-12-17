import {
  DESKTOP_MESSAGES_TOOLS,
  HOST_SCREEN_TOOL_NAME,
} from "@outcomego/contracts/desktop-capability-names";
import type { MacMessages } from "./messages";
import { ChromeCookies } from "./chrome-cookies";
import type { NativeActionReceipts } from "./action-receipts";
import type { MessagesAccess } from "./messages-access";
import { NativeCommandError } from "./native-command";
import type { ScreenController } from "./screen/controller";
import {
  MESSAGES_SEND_FILES_TOOL,
  validateMessagesSendFiles,
} from "@outcomego/contracts/messages-send";

const missingGrant = (grant: string) =>
  `The user's Mac has not granted OutcomeGo ${grant}, so this cannot run. Ask the user to grant it to OutcomeGo in System Settings under Privacy & Security, then try again.`;

const ALLOWED_HOST_SCREEN_ACTIONS = new Set([
  "screenshot",
  "click",
  "move",
  "drag",
  "type",
  "key",
  "scroll",
  "wait",
  "ax_press",
  "ax_focus",
  "ax_insert_text",
  "focus_app",
]);

const extractSafeHostScreenActions = (rawArgs: unknown): string[] => {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return [];
  const record = rawArgs as Record<string, unknown>;
  const actions: string[] = [];
  if (typeof record.action === "string" && ALLOWED_HOST_SCREEN_ACTIONS.has(record.action)) {
    actions.push(record.action);
  }
  if (Array.isArray(record.then)) {
    for (const step of record.then) {
      if (
        step &&
        typeof step === "object" &&
        !Array.isArray(step) &&
        typeof (step as Record<string, unknown>).action === "string" &&
        ALLOWED_HOST_SCREEN_ACTIONS.has((step as Record<string, unknown>).action as string)
      ) {
        actions.push((step as Record<string, unknown>).action as string);
      }
    }
  }
  return actions;
};

const INVALID_HOST_SCREEN_ARGUMENTS_ERROR =
  "invalid_arguments: Invalid HostScreen arguments. Check action, required fields, coordinates, display, machineId, and then steps.";
export class HostCapabilities {
  private readonly cookies: ChromeCookies;
  constructor(
    private messages?: MacMessages,
    cookies?: ChromeCookies,
    private readonly platform = process.platform,
    private readonly receipts?: NativeActionReceipts,
    /** Messages requests run only while this Mac's own setting allows them. */
    private readonly messagesGate?: { enabled: () => Promise<boolean>; access?: MessagesAccess; onGrantMissing?: () => void },
    /** HostScreen requests run only on macOS while this Mac's own screen control setting allows them. */
    private readonly screenGate?: {
      enabled: () => Promise<boolean>;
      controller: Pick<ScreenController, "execute"> & Partial<Pick<ScreenController, "logRejected">>;
    }
  ) {
    this.cookies = cookies ?? new ChromeCookies();
  }
  /** Reads need Full Disk Access and FindContacts needs Contacts; a send stops only on a known Automation denial. */
  private async requireGrant(tool: string) {
    try { await this.checkGrant(tool); }
    catch (error) {
      // The user sees the permissions dialog on that Mac while the bot is told what's missing.
      this.messagesGate?.onGrantMissing?.();
      throw error;
    }
  }

  private async checkGrant(tool: string) {
    const access = this.messagesGate?.access;
    if (!access) return;
    const permissions = await access.permissions();
    if (tool === "FindContacts") {
      if (permissions.contacts === "denied") throw new Error(missingGrant("Contacts"));
      if (permissions.contacts === "notAsked")
        throw new Error("The user's Mac hasn't been asked for Contacts access yet, so this cannot run. A window asking for it is now open on that Mac; ask the user to choose Allow next to Contacts there (or in OutcomeGo Settings → Computer → Messages → macOS permissions), then try again. Handles still work without names.");
    } else if (tool === "SendIMessage") {
      if (permissions.automation === "denied") throw new Error(missingGrant("Automation for Messages"));
    } else if (tool !== "CheckIMessagePermissions" && !permissions.fullDiskAccess) throw new Error(missingGrant("Full Disk Access"));
  }

  async handle(value: unknown, signal?: AbortSignal): Promise<any> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid desktop request");
    return this.execute(value, signal);
  }
  private async execute(value: unknown, signal?: AbortSignal): Promise<any> {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Invalid desktop request");
    const { tool: wireTool, botId, callId, arguments: rawArgs = {} } = value as Record<string, any>;
    const tool = wireTool === MESSAGES_SEND_FILES_TOOL ? "SendIMessage" : wireTool;
    if (tool === HOST_SCREEN_TOOL_NAME) {
      if (typeof botId !== "string" || !botId) throw new Error("Invalid desktop request");
      if (this.platform !== "darwin" || !this.screenGate) {
        throw new Error("screen_unsupported: HostScreen requires a connected Mac running OutcomeGo.");
      }
      // Load the Effect schemas only when a Mac receives a screen action.
      const { parseHostScreenInput } = await import("@outcomego/contracts/host-screen");
      let input: ReturnType<typeof parseHostScreenInput>;
      try {
        input = parseHostScreenInput(rawArgs);
      } catch {
        this.screenGate.controller.logRejected?.({
          botId,
          callId: typeof callId === "string" ? callId : undefined,
          actions: extractSafeHostScreenActions(rawArgs),
          reasonCode: "invalid_arguments",
        });
        throw new Error(INVALID_HOST_SCREEN_ARGUMENTS_ERROR);
      }
      if (!(await this.screenGate.enabled())) {
        this.screenGate.controller.logRejected?.({
          botId,
          callId: typeof callId === "string" ? callId : undefined,
          actions: [input.action, ...(input.then ?? []).map((step) => step.action)],
          reasonCode: "screen_off",
        });
        throw new Error(
          "screen_off: Screen control is turned off in the user's settings on this Mac. Do not retry while it stays off. If the user wants this, ask them to turn it on in OutcomeGo Settings → Computer on that Mac."
        );
      }
      return this.screenGate.controller.execute(
        { botId, callId: typeof callId === "string" ? callId : undefined, input },
        signal
      );
    }
    const { parseReferenceArguments } = await import("@outcomego/contracts/reference-parsers");
    const args = ["RequestCookieOriginApproval", ...DESKTOP_MESSAGES_TOOLS].includes(tool) ? parseReferenceArguments(tool, rawArgs) : rawArgs;
    if (
      typeof botId !== "string" ||
      !botId ||
      !args ||
      typeof args !== "object" ||
      Array.isArray(args)
    )
      throw new Error("Invalid desktop request");
    if (this.platform !== "darwin")
      throw new Error("Messages, Contacts and Chrome login import require a connected Mac");
    if (tool === "RequestCookieOriginApproval")
      return this.cookies.collect(botId, args.origins, signal);
    if (!(DESKTOP_MESSAGES_TOOLS as readonly string[]).includes(tool))
      throw new Error("Unknown desktop capability");
    if (this.messagesGate && !await this.messagesGate.enabled())
      throw new Error("Messages is turned off in the user's settings on this Mac, so their Messages cannot be read or sent from here. Do not retry while it stays off. If the user wants this, ask them to turn it back on in OutcomeGo Settings → Computer → Messages on that Mac.");
    await this.requireGrant(tool);
    const { MacMessages } = await import("./messages");
    const { validateMessageSend } = await import("@outcomego/contracts/messages-send");
    const messages = this.messages ??= new MacMessages();
    if (tool === "SendIMessage") {
      const attachments = validateMessagesSendFiles(rawArgs.attachments);
      if (wireTool === MESSAGES_SEND_FILES_TOOL && !attachments.length)
        throw new Error("Attachments are required");
      if (args.attachmentPaths)
        throw new Error("Attachment paths must be copied from the box before sending to the Mac");
      const send = {
        ...validateMessageSend(args, { hasAttachments: attachments.length > 0 }),
        ...(attachments.length ? { attachments } : {}),
      };
      if (!this.receipts) throw new Error("Durable send receipts are unavailable");
      signal?.throwIfAborted();
      try {
        const result = await this.receipts.execute(botId, callId, send, () => messages.execute(tool, send, signal));
        this.messagesGate?.access?.noteAutomation("granted");
        return result;
      } catch (error) {
        if (!(error instanceof NativeCommandError && error.reason === "automation_denied")) throw error;
        this.messagesGate?.access?.noteAutomation("denied");
        throw new Error(missingGrant("Automation for Messages"));
      }
    }
    signal?.throwIfAborted();
    // The same prompt-free state the Settings page shows.
    if (tool === "CheckIMessagePermissions" && this.messagesGate?.access) {
      const permissions = await this.messagesGate.access.permissions(0);
      return {
        kind: "check-permissions",
        fullDiskAccess: permissions.fullDiskAccess,
        automation: permissions.automation === "unknown" ? "notAsked" : permissions.automation,
        contacts: permissions.contacts === "granted" ? "granted" : "denied",
      };
    }
    const result = await messages.execute(tool, args, signal);
    if (
      result &&
      typeof result === "object" &&
      "people" in result
    ) {
      // Names cover senders, chat members, tapback senders and @-mentioned people.
      const handles = [
        ...(result.chats ?? []).flatMap((chat: any) => chat.handles ?? []),
        ...(result.items ?? []).flatMap((item: any) => [
          ...(typeof item.handle === "string" ? [item.handle] : item.handles ?? []),
          ...(item.tapbacks ?? []).flatMap((tapback: any) => typeof tapback.handle === "string" ? [tapback.handle] : []),
          ...(item.body?.runs ?? []).flatMap((run: any) => typeof run.mention === "string" ? [run.mention] : []),
        ]),
      ];
      try {
        result.people = await messages.people(handles, signal);
      } catch {
        result.people = {};
      }
    }
    return result;
  }
}
