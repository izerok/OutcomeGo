import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import {
  CreateGroupInput,
  SetChannelMembersInput,
  UpdateGroupCoordinationInput,
} from "../src/index";

const decode = <A>(schema: Schema.Schema<A>, value: unknown): A =>
  Schema.decodeUnknownSync(schema as Schema.Schema.AnyNoContext)(value, {
    onExcessProperty: "error",
  }) as A;

describe("coordinated group inputs (specs/021)", () => {
  test("create group carries mode, coordinator and wake policy; botIds cap is 24", () => {
    const botIds = Array.from({ length: 24 }, (_, index) => `bot-${index}`);
    expect(
      decode(CreateGroupInput, {
        name: "Crew",
        botIds,
        groupMode: "coordinated",
        coordinatorBotId: "bot-0",
        wakePolicy: "all_turns",
      })
    ).toEqual({
      name: "Crew",
      botIds,
      groupMode: "coordinated",
      coordinatorBotId: "bot-0",
      wakePolicy: "all_turns",
    });
    // Relay creation without the new fields still decodes exactly as before.
    expect(decode(CreateGroupInput, { name: "Crew", botIds: ["a"] })).toEqual({
      name: "Crew",
      botIds: ["a"],
    });
    expect(() =>
      decode(CreateGroupInput, { name: "Crew", botIds: [...botIds, "bot-24"] })
    ).toThrow();
    expect(() =>
      decode(CreateGroupInput, { name: "Crew", botIds: ["a"], groupMode: "bogus" })
    ).toThrow();
  });

  test("set members cap is 24 at the contract; the server enforces the per-mode cap", () => {
    const botIds = Array.from({ length: 24 }, (_, index) => `bot-${index}`);
    expect(decode(SetChannelMembersInput, { botIds, clientId: "client-123" }).botIds).toEqual(
      botIds
    );
    expect(() =>
      decode(SetChannelMembersInput, { botIds: [...botIds, "x"], clientId: "client-123" })
    ).toThrow();
  });

  test("update coordination accepts partial fields and a null coordinator", () => {
    expect(
      decode(UpdateGroupCoordinationInput, {
        groupMode: "relay",
        coordinatorBotId: null,
        clientId: "client-123",
      })
    ).toEqual({ groupMode: "relay", coordinatorBotId: null, clientId: "client-123" });
    expect(
      decode(UpdateGroupCoordinationInput, {
        goalTitle: "Launch",
        goalCriteria: "green CI",
        goalStatus: "active",
        clientId: "client-123",
      }).goalStatus
    ).toBe("active");
    expect(() =>
      decode(UpdateGroupCoordinationInput, { goalStatus: "bogus", clientId: "client-123" })
    ).toThrow();
    expect(() => decode(UpdateGroupCoordinationInput, { groupMode: "coordinated" })).toThrow();
  });
});
