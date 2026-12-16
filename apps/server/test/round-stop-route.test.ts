import { expect, test } from "bun:test";
import { ChannelRoundStopInput } from "@outcomego/contracts";
import { Effect } from "effect";
import { optionalBodyRoute } from "../src/routes/dispatch";

const route = optionalBodyRoute(
  "POST",
  /^\/api\/channels\/([^/]+)\/round\/stop$/,
  ChannelRoundStopInput,
  (_context, id, input) =>
    Effect.succeed({ channelId: id, expectedRunIds: input.expectedRunIds ?? null })
);

const call = (body?: string) =>
  route({
    app: {} as never,
    request: new Request("http://outcomego.test/api/channels/chan/round/stop", {
      method: "POST",
      body,
    }),
    url: new URL("http://outcomego.test/api/channels/chan/round/stop"),
    path: "/api/channels/chan/round/stop",
    authMode: "none" as never,
    authenticatedSessionId: null,
  });

test("the round stop route accepts the expected runs, and no body at all", async () => {
  const withExpected = await call(JSON.stringify({ expectedRunIds: ["run-1"] }));
  expect(await withExpected!.json()).toEqual({
    channelId: "chan",
    expectedRunIds: ["run-1"],
  });

  // Older clients post with no body; that stops whatever is running.
  const withoutBody = await call();
  expect(await withoutBody!.json()).toEqual({ channelId: "chan", expectedRunIds: null });

  const emptyObject = await call("{}");
  expect(await emptyObject!.json()).toEqual({ channelId: "chan", expectedRunIds: null });
});

test("the round stop route rejects a malformed body", async () => {
  await expect(call("not json")).rejects.toMatchObject({ status: 400, code: "invalid_json" });
  await expect(call(JSON.stringify({ expectedRunIds: [42] }))).rejects.toMatchObject({
    status: 400,
    code: "invalid_request",
  });
});
