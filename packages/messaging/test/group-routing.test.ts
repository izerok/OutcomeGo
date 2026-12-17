import { describe, expect, test } from "bun:test";
import {
  COORDINATED_GROUP_MAX_MEMBERS,
  GROUP_MAX_MEMBERS,
  groupMaxMembers,
  groupMemberMentionHandles,
  resolveCoordinatedResponderIds,
  resolveCoordinatedVoiceResponderIds,
  matchVoiceResponders,
  groupMemberTurnCap,
  groupVisibilityClauses,
  parseGroupMentions,
  resolveGroupResponderIds,
  isAddressedTurn,
  resolveRelayResponders,
  resolveVoiceResponders,
  rotateGroupResponders,
} from "../src/group-routing";

const members = [
  { id: "one", name: "Parity Probe v3" },
  { id: "two", name: "Research Bot" },
  { id: "three", name: "QA" },
];

describe("OutcomeGo-compatible group routing", () => {
  test("builds full-name-without-spaces and first-token handles", () => {
    expect(groupMemberMentionHandles("Parity Probe v3")).toEqual(["parity probe v3", "parityprobev3", "parity"]);
  });

  test("matches bounded member handles and everyone aliases", () => {
    expect(parseGroupMentions("Ask @Parity and @researchbot.", members)).toEqual({
      isEveryone: false,
      memberIds: ["one", "two"],
    });
    expect(parseGroupMentions("hi@example.com and x@Parity should not match", members)).toEqual({
      isEveryone: false,
      memberIds: [],
    });
    expect(parseGroupMentions("@all take a look", members).isEveryone).toBe(true);
  });

  test("no mention and everyone route to all members", () => {
    expect(
      resolveGroupResponderIds(members, [{ sender: "user", content: "Please review" }])
    ).toEqual(["one", "two", "three"]);
    expect(
      resolveGroupResponderIds(members, [{ sender: "user", content: "@everyone review" }])
    ).toEqual(["one", "two", "three"]);
  });

  test("one or multiple mentions route only to matched members", () => {
    expect(resolveGroupResponderIds(members, [{ sender: "user", content: "@QA run it" }])).toEqual([
      "three",
    ]);
    expect(
      resolveGroupResponderIds(members, [
        { sender: "user", content: "@Parity start" },
        { sender: "agent", content: "@research please follow up" },
      ])
    ).toEqual(["one", "two"]);
  });

  test("routing scans only from the last user message", () => {
    expect(
      resolveGroupResponderIds(members, [
        { sender: "user", content: "@QA old task" },
        { sender: "agent", content: "done" },
        { sender: "user", content: "@Parity new task" },
      ])
    ).toEqual(["one"]);
  });

  test("attachment-only first round selects everyone and order rotates", () => {
    expect(resolveGroupResponderIds(members, [], { attachmentOnlyFirstRound: true })).toEqual([
      "one",
      "two",
      "three",
    ]);
    expect(rotateGroupResponders(["one", "two", "three"], 1)).toEqual(["two", "three", "one"]);
  });

  test("freezes the base snapshot while admitting only earlier same-round outputs", () => {
    expect(
      groupVisibilityClauses({
        rootSequence: 97n,
        triggerSequence: 100n,
        lastTargetSequence: null,
        earlierRunIds: ["run-first", "run-first", "run-second"],
      })
    ).toEqual([
      { sequence: { lte: 100n } },
      {
        sender: "agent",
        sourceRunId: { in: ["run-first", "run-second"] },
        sequence: { gt: 100n },
      },
    ]);

    expect(
      groupVisibilityClauses({
        rootSequence: 97n,
        triggerSequence: 100n,
        lastTargetSequence: 99n,
        earlierRunIds: [],
      })
    ).toEqual([{ sequence: { gt: 99n, lte: 100n } }]);
  });
});

test("mention boundaries match punctuation, Unicode names and full spaced names", () => {
  const people = [{ id: "qa", name: "QA" }, { id: "jp", name: "日本語" }, { id: "spaced", name: "Research Bot" }];
  for (const input of ["@QA.foo", "@QA_hello", "@QA-hello", "(@QA), hi"]) expect(parseGroupMentions(input, people).memberIds).toEqual(["qa"]);
  expect(parseGroupMentions("@Research Bot", people).memberIds).toEqual(["spaced"]);
  expect(parseGroupMentions("@日本語", people).memberIds).toEqual(["jp"]);
  expect(parseGroupMentions("email@QA.com x@QA @QAbot", people).memberIds).toEqual([]);
});

test("resolves voice responders from the current transcript in participant order", () => {
  const people = [
    { id: "max", name: "Max" },
    { id: "maximum", name: "Maximum" },
    { id: "jp", name: "日本 語" },
  ];
  expect(resolveVoiceResponders("Max, please answer", people, "jp")).toEqual(["max"]);
  expect(resolveVoiceResponders("maximum and 日本語", people, "max")).toEqual(["maximum", "jp"]);
  expect(resolveVoiceResponders("please answer", people, "jp")).toEqual(["jp"]);
});

test("voice everyone aliases select all participants", () => {
  const people = [{ id: "one", name: "One" }, { id: "two", name: "二号" }];
  expect(resolveVoiceResponders("所有人来回答", people, "one")).toEqual(["one", "two"]);
  expect(resolveVoiceResponders("大家一起", people, "one")).toEqual(["one", "two"]);
  expect(resolveVoiceResponders("everyone please", people, "one")).toEqual(["one", "two"]);
});

test("voice ASCII names use word boundaries and longer names win", () => {
  const people = [
    { id: "research", name: "Research" },
    { id: "researchBot", name: "Research Bot" },
    { id: "qa", name: "QA" },
  ];
  expect(resolveVoiceResponders("Research Bot, answer", people, "qa")).toEqual(["researchBot"]);
  expect(resolveVoiceResponders("Research, answer", people, "qa")).toEqual(["research"]);
  expect(resolveVoiceResponders("ResearchBotly", people, "qa")).toEqual(["qa"]);
});

test("voice collective address and ASR homophones route to the right members", () => {
  const people = [{ id: "man", name: "小满" }, { id: "fei", name: "小菲" }];
  expect(resolveVoiceResponders("你们两个各说一句话", people, "man")).toEqual(["man", "fei"]);
  expect(resolveVoiceResponders("you two debate", people, "man")).toEqual(["man", "fei"]);
  // 小飞 is how recognition heard 小菲.
  expect(resolveVoiceResponders("小飞该你说了", people, "man")).toEqual(["fei"]);
  expect(resolveVoiceResponders("小满你好", people, "fei")).toEqual(["man"]);
});

test("a voice reply hands the next turn only to members it @-names", () => {
  const people = [{ id: "man", name: "小满" }, { id: "fei", name: "小菲" }, { id: "qa", name: "QA" }];
  expect(resolveRelayResponders("我说完了。@小菲 到你了", people, "man")).toEqual(["fei"]);
  expect(resolveRelayResponders("@小满 我自己", people, "man")).toEqual([]);
  expect(resolveRelayResponders("没有点名", people, "man")).toEqual([]);
  expect(resolveRelayResponders("@everyone 都说说", people, "man")).toEqual(["fei", "qa"]);
  // An old name in a two-member room still reaches the only other member.
  expect(resolveRelayResponders("@飞飞 到你了", people.slice(0, 2), "man")).toEqual(["fei"]);
  expect(resolveRelayResponders("@飞飞 到你了", people, "man")).toEqual([]);
  expect(resolveRelayResponders("mail me at a@b.com", people.slice(0, 2), "man")).toEqual([]);
});

test("a turn is addressed when spoken, or when a user @-names the bot", () => {
  const bot = { id: "fei", name: "小菲" };
  expect(isAddressedTurn({ rootIsVoice: true, triggerIsUser: false, triggerContent: "" }, bot)).toBe(true);
  expect(isAddressedTurn({ rootIsVoice: false, triggerIsUser: true, triggerContent: "@小菲 你怎么不说话?" }, bot)).toBe(true);
  expect(isAddressedTurn({ rootIsVoice: false, triggerIsUser: true, triggerContent: "@everyone hi" }, bot)).toBe(true);
  expect(isAddressedTurn({ rootIsVoice: false, triggerIsUser: true, triggerContent: "大家好" }, bot)).toBe(false);
  expect(isAddressedTurn({ rootIsVoice: false, triggerIsUser: false, triggerContent: "@小菲 看看" }, bot)).toBe(false);
});

describe("coordinated group routing (specs/021)", () => {
  test("member limits differ by mode", () => {
    expect(GROUP_MAX_MEMBERS).toBe(6);
    expect(COORDINATED_GROUP_MAX_MEMBERS).toBe(24);
    expect(groupMaxMembers("relay")).toBe(6);
    expect(groupMaxMembers("coordinated")).toBe(24);
    expect(groupMaxMembers(undefined)).toBe(6);
  });

  test("chief_first wakes only the coordinator on a plain user message", () => {
    expect(resolveCoordinatedResponderIds(members, "two", "chief_first", "Please review")).toEqual(["two"]);
    expect(resolveCoordinatedResponderIds(members, "two", undefined, "Please review")).toEqual(["two"]);
  });

  test("all_turns wakes everyone on a plain user message", () => {
    expect(resolveCoordinatedResponderIds(members, "two", "all_turns", "Please review")).toEqual([
      "one",
      "two",
      "three",
    ]);
  });

  test("@member wakes only the named members under either policy", () => {
    expect(resolveCoordinatedResponderIds(members, "two", "chief_first", "@QA run it")).toEqual(["three"]);
    expect(
      resolveCoordinatedResponderIds(members, "two", "all_turns", "@Parity and @QA run it")
    ).toEqual(["one", "three"]);
    expect(resolveCoordinatedResponderIds(members, "two", "chief_first", "@Research Bot go")).toEqual(["two"]);
  });

  test("@all and @everyone wake everyone under either policy", () => {
    expect(resolveCoordinatedResponderIds(members, "two", "chief_first", "@all look")).toEqual([
      "one",
      "two",
      "three",
    ]);
    expect(resolveCoordinatedResponderIds(members, "two", "all_turns", "@everyone look")).toEqual([
      "one",
      "two",
      "three",
    ]);
  });

  test("a missing or non-member coordinator falls back to the first member", () => {
    expect(resolveCoordinatedResponderIds(members, null, "chief_first", "hi")).toEqual(["one"]);
    expect(resolveCoordinatedResponderIds(members, "gone", "chief_first", "hi")).toEqual(["one"]);
    expect(resolveCoordinatedResponderIds([], "two", "chief_first", "hi")).toEqual([]);
  });
});

describe("coordinated voice routing and message budget (specs/021)", () => {
  const participants = [
    { id: "chief", name: "Chief" },
    { id: "fei", name: "小菲" },
    { id: "qa", name: "QA" },
  ];

  test("matchVoiceResponders is empty when nobody is named", () => {
    expect(matchVoiceResponders("please review this", participants)).toEqual([]);
    expect(matchVoiceResponders("小菲你看一下", participants)).toEqual(["fei"]);
    expect(matchVoiceResponders("大家一起看", participants)).toEqual(["chief", "fei", "qa"]);
  });

  test("chief_first voice wakes only the coordinator when nobody is named", () => {
    expect(
      resolveCoordinatedVoiceResponderIds("please review", participants, "chief", "chief_first", "qa")
    ).toEqual(["chief"]);
    // Naming a member wakes exactly them, even under chief_first.
    expect(
      resolveCoordinatedVoiceResponderIds("QA please check", participants, "chief", "chief_first", "chief")
    ).toEqual(["qa"]);
    // Naming the default bot explicitly is honoured, not rerouted to the coordinator.
    expect(
      resolveCoordinatedVoiceResponderIds("QA, you answer", participants, "chief", "chief_first", "qa")
    ).toEqual(["qa"]);
  });

  test("all_turns voice wakes every participant when nobody is named", () => {
    expect(
      resolveCoordinatedVoiceResponderIds("status please", participants, "chief", "all_turns", "qa")
    ).toEqual(["chief", "fei", "qa"]);
  });

  test("a coordinator outside the call falls back to the session bot, never a non-participant", () => {
    const withoutChief = participants.slice(1);
    expect(
      resolveCoordinatedVoiceResponderIds("please review", withoutChief, "chief", "chief_first", "qa")
    ).toEqual(["qa"]);
    expect(
      resolveCoordinatedVoiceResponderIds("please review", withoutChief, "chief", "chief_first", "gone")
    ).toEqual(["fei"]);
    expect(resolveCoordinatedVoiceResponderIds("hi", [], "chief", "chief_first", "qa")).toEqual([]);
  });

  test("the delivered-message cap scales with coordinated deliveries, relay stays flat", () => {
    expect(groupMemberTurnCap("relay", 24)).toBe(10);
    expect(groupMemberTurnCap(undefined, 24)).toBe(10);
    expect(groupMemberTurnCap("coordinated", 1)).toBe(10);
    expect(groupMemberTurnCap("coordinated", 6)).toBe(18);
    expect(groupMemberTurnCap("coordinated", 24)).toBe(72);
  });
});
