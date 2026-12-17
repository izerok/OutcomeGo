export const DESKTOP_MESSAGES_TOOLS = [
  "FindContacts",
  "FindIMessageChats",
  "ChatItems",
  "SearchIMessages",
  "IMessageActivity",
  "FetchIMessageAttachment",
  "SendIMessage",
  "CheckIMessagePermissions",
] as const;

/** Every Messages tool can name the Mac it runs on; the server picks one when it is omitted. */
export const MESSAGES_MACHINE_ID_DESCRIPTION =
  "The Mac to use: a machineId from ListMachines whose `messages` is `ready` or `needs_permission`. Omit it to use the Mac the user's latest message came from, or the only connected Mac with Messages turned on.";

/**
 * Screen control of the user's own Mac. Deliberately absent from DESKTOP_MESSAGES_TOOLS and
 * DESKTOP_CAPABILITY_TOOLS: only the graphical computerUse worker receives it.
 */
export const HOST_SCREEN_TOOL_NAME = "HostScreen";
export const HOST_SCREEN_STREAM_PROTOCOL = "outcomego-screen-stream-v1";

export const HOST_SCREEN_MACHINE_ID_DESCRIPTION =
  "The Mac to control: a machineId from ListMachines whose `screen` is `ready` or `needs_permission`. Omit it to use the Mac the user's latest message came from, or the only connected Mac with screen control turned on.";
