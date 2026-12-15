import { describe, expect, test } from "bun:test";
import {
  CHANNEL_UPDATE_COORDINATOR_REMOVAL,
  CHANNEL_UPDATE_NEEDS_MEMBER,
  CHANNEL_UPDATE_NOTHING_TO_CHANGE,
  channelNotFoundMessage,
  channelUpdateTooLargeMessage,
  nextChannelMemberIds,
} from "../../src/services/administration-service";

describe("OutcomeGo-compatible channel administration", () => {
  test("keeps the exact no-op, empty-roster, and not-found results", () => {
    expect(CHANNEL_UPDATE_NOTHING_TO_CHANGE).toBe(
      "Nothing to change: provide add_member_ids and/or remove_member_ids."
    );
    expect(CHANNEL_UPDATE_NEEDS_MEMBER).toBe(
      "A channel needs at least one member, so this removal was not applied."
    );
    expect(channelNotFoundMessage("group-1")).toBe("No channel found with id group-1.");
  });

  test("updates atomically with remove-wins ordering and never truncates the roster", () => {
    expect(
      nextChannelMemberIds({
        current: ["one", "two"],
        validAdds: ["two", "three", "one"],
        removes: ["one"],
      })
    ).toEqual(["two", "three"]);
    // Overflow is returned whole so the caller can refuse it against the mode
    // limit (relay 6 / coordinated 24) instead of silently dropping members.
    expect(
      nextChannelMemberIds({
        current: ["one", "two"],
        validAdds: ["three", "four", "five", "six", "seven"],
        removes: [],
      })
    ).toEqual(["one", "two", "three", "four", "five", "six", "seven"]);
    const coordinated = Array.from({ length: 24 }, (_, index) => `bot-${index}`);
    expect(
      nextChannelMemberIds({ current: coordinated, validAdds: [], removes: ["bot-23"] })
    ).toHaveLength(23);
    expect(
      nextChannelMemberIds({ current: coordinated, validAdds: ["bot-24"], removes: [] })
    ).toHaveLength(25);
  });

  test("refusal messages name the mode limit and the coordinator rule", () => {
    expect(channelUpdateTooLargeMessage("coordinated", 24)).toContain("at most 24 members");
    expect(channelUpdateTooLargeMessage("relay", 6)).toContain("at most 6 members");
    expect(CHANNEL_UPDATE_COORDINATOR_REMOVAL).toContain("coordinator cannot be removed");
  });
});
