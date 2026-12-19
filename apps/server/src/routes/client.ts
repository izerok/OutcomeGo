import {
  ApiError,
  BotMemoryCreateInput,
  BotMemoryCurationUpdateInput,
  BotMemoryUpdateInput,
  LocationSubmission,
  UpdateLocationSharingInput,
  MarkChannelReadInput,
  RegisterPushDeviceInput,
  UpdateNotificationPresenceInput,
  UpdateFeatureSettingsInput,
  UpdateNotificationPreferencesInput,
  UpdateUserTimeZoneInput,
  type SearchCategory,
  UploadAssetInput,
} from "@outcomego/contracts";
import { json, parseBody } from "../http";
import { assertEnterpriseClientCapabilities } from "../api-auth";
import {
  assertBotOwnership,
  assertChannelBotOwnership,
  ownershipActorFromRouteContext,
} from "../services/bot-ownership-guard";
import { buildSpaceContextView } from "../space-mode";
import {
  assertFeatureSettingsWritable,
  sanitizeFeatureSettingsView,
} from "../services/model-governance";
import {
  assetUploadByteLimit,
  decodeFileNameHeader,
  isAssetUploadEnvelope,
  requireAssetBody,
} from "../services/asset-service";
import { type RouteContext, run } from "./context";
import { bodyRoute, dispatchRoutes, effectRoute } from "./dispatch";
import { searchCategories } from "./input";

export async function clientRoutes(context: RouteContext): Promise<Response | undefined> {
  const { app, request, url, path, authMode, authenticatedSessionId } = context;
  assertEnterpriseClientCapabilities(request);

  const botMemoryOrIdentityMatch = path.match(/^\/api\/bots\/([^/]+)\/(?:identity\/revisions|memories|memory-snapshots|memory-curation)(?:\/|$)/);
  if (botMemoryOrIdentityMatch?.[1]) {
    if (app?.prisma) {
      await assertBotOwnership(
        app.prisma,
        decodeURIComponent(botMemoryOrIdentityMatch[1]),
        ownershipActorFromRouteContext(context),
        { operation: `bot.memory_or_identity.${request.method.toLowerCase()}` }
      );
    }
  }
  const channelReadMatch = path.match(/^\/api\/channels\/([^/]+)\/read$/);
  if (channelReadMatch?.[1] && app?.prisma) {
    await assertChannelBotOwnership(
      app.prisma,
      decodeURIComponent(channelReadMatch[1]),
      ownershipActorFromRouteContext(context),
      "channel.read"
    );
  }

  const identityMatch = path.match(/^\/api\/bots\/([^/]+)\/identity\/revisions(?:\/([^/]+)(\/restore)?)?$/);
  if (identityMatch?.[1]) {
    if (authMode === "required" && !authenticatedSessionId) {
      throw new ApiError(401, "unauthorized", "Sign in to OutcomeGo to continue");
    }
    const botId = decodeURIComponent(identityMatch[1]);
    const revisionId = identityMatch[2] && decodeURIComponent(identityMatch[2]);
    const headers = { "cache-control": "no-store" };
    if (request.method === "GET" && !identityMatch[3]) {
      const result = revisionId ? await run(app.bots.identityRevision(botId, revisionId)) : await run(app.bots.identityRevisions(botId));
      return json(result, 200, headers);
    }
    if (request.method === "POST" && revisionId && identityMatch[3]) {
      return json(await run(app.bots.restoreIdentityRevision(botId, revisionId)), 200, headers);
    }
  }

  if (path === "/api/location") {
    if (request.method === "GET")
      return json(await app.userLocations.read(authenticatedSessionId), 200, { "cache-control": "no-store" });
    if (request.method === "PUT")
      return json(await app.userLocations.write(authenticatedSessionId, await parseBody(request, LocationSubmission)), 200, { "cache-control": "no-store" });
    if (request.method === "DELETE")
      return json(await app.userLocations.clear(authenticatedSessionId), 200, { "cache-control": "no-store" });
  }
  if (path === "/api/location/sharing" && request.method === "PUT")
    return json(await app.userLocations.updateSharing(authenticatedSessionId, await parseBody(request, UpdateLocationSharingInput)), 200, { "cache-control": "no-store" });

  if (request.method === "POST" && path === "/api/notification-devices") {
    if (authMode === "required" && !authenticatedSessionId) {
      return json(
        { error: { code: "unauthorized", message: "Sign in to OutcomeGo to continue" } },
        401
      );
    }
    return json(
      await run(
        app.registerPushDevice(
          await parseBody(request, RegisterPushDeviceInput),
          authMode === "required"
            ? { mode: "required", sessionId: authenticatedSessionId as string }
            : { mode: "disabled" }
        )
      ),
      201
    );
  }
  if (path === "/api/notification-presence" && request.method === "POST") {
    if (authMode === "required" && !authenticatedSessionId) return json({ error: { code: "unauthorized", message: "Sign in to OutcomeGo to continue" } }, 401);
    return json(await run(app.notifications.updatePresence(
      await parseBody(request, UpdateNotificationPresenceInput),
      authMode === "required" ? { mode: "required", sessionId: authenticatedSessionId! } : { mode: "disabled" }
    )), 200, { "cache-control": "no-store" });
  }
  if (path === "/api/notification-preferences" && request.method === "GET") {
    return json(await run(app.notifications.routing()), 200, { "cache-control": "no-store" });
  }
  if (path === "/api/notification-preferences" && request.method === "PATCH") {
    const input = await parseBody(request, UpdateNotificationPreferencesInput);
    return json(await run(app.notifications.updatePreferences(input)));
  }
  if (path === "/api/feature-settings" && request.method === "GET") {
    return json(sanitizeFeatureSettingsView(await app.featureSettings()), 200, { "cache-control": "no-store" });
  }
  if (path === "/api/feature-settings" && request.method === "PATCH") {
    const input = await parseBody(request, UpdateFeatureSettingsInput);
    assertFeatureSettingsWritable(input);
    return json(sanitizeFeatureSettingsView(await app.updateFeatureSettings(input)));
  }
  if (path === "/api/time-zone" && request.method === "GET") {
    return json(await app.userTimeZone(), 200, { "cache-control": "no-store" });
  }
  if (path === "/api/time-zone" && request.method === "PATCH") {
    return json(await app.updateUserTimeZone(await parseBody(request, UpdateUserTimeZoneInput)));
  }
  if (request.method === "GET" && path === "/api/notification-state") {
    return json(await run(app.notifications.snapshot()), 200, { "cache-control": "no-store" });
  }

  if (request.method === "GET" && path === "/api/client-bootstrap") {
    const startedAt = performance.now();
    const bootstrap = await run(app.clientBootstrap());
    const spaceContext = buildSpaceContextView({
      serverDisplayUrl: process.env.OUTCOMEGO_PUBLIC_URL?.trim() || url.origin,
      ...(context.authenticatedUserName ? { userDisplayName: context.authenticatedUserName } : {}),
      ...(bootstrap.spaceContext
        ? {
            policyState: bootstrap.spaceContext.policyState,
            grantedCapabilities: bootstrap.spaceContext.grantedCapabilities,
          }
        : {}),
    });
    return json({ ...bootstrap, spaceContext }, 200, {
      "server-timing": `bootstrap;dur=${(performance.now() - startedAt).toFixed(2)}`,
    });
  }

  if (request.method === "POST" && path === "/api/assets") {
    const encodedFileName = request.headers.get("x-file-name");
    const contentType = request.headers.get("content-type") ?? "application/octet-stream";
    if (isAssetUploadEnvelope(contentType, encodedFileName)) {
      return json(await run(app.uploadAsset(await parseBody(request, UploadAssetInput))), 201);
    }
    const fileName = decodeFileNameHeader(encodedFileName);
    const byteLimit = assetUploadByteLimit(contentType, fileName);
    const declaredLength = Number(request.headers.get("content-length") ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > byteLimit) {
      throw new ApiError(413, "asset_too_large", `Attachment exceeds ${byteLimit} bytes`);
    }
    const stream = requireAssetBody(request.body);
    return json(
      await run(app.uploadBinaryAsset(stream, contentType, fileName, request.signal)),
      201
    );
  }
  if (request.method === "GET" && path === "/api/search") {
    assertEnterpriseClientCapabilities(request);
    const startedAt = performance.now();
    const categoryValue = url.searchParams.get("category") ?? "all";
    if (!searchCategories.has(categoryValue as SearchCategory)) {
      throw new ApiError(400, "invalid_search_category", "Unknown search category");
    }
    const actor = ownershipActorFromRouteContext(context);
    const results = await run(
      app.search(url.searchParams.get("q") ?? "", categoryValue as SearchCategory, {
        actorUserId: actor.userId,
      })
    );
    return json(results, 200, {
      "server-timing": `search;dur=${(performance.now() - startedAt).toFixed(2)}`,
    });
  }

  return dispatchRoutes(context, routes);
}

const routes = [
  bodyRoute("POST", /^\/api\/bots\/([^/]+)\/memories$/, BotMemoryCreateInput, ({ app }, id, input) =>
    app.createBotMemory(decodeURIComponent(id), input)),
  bodyRoute("PATCH", /^\/api\/bots\/([^/]+)\/memories\/([^/]+)$/, BotMemoryUpdateInput, ({ app }, id, input, memoryId) =>
    app.updateBotMemory(decodeURIComponent(id), decodeURIComponent(memoryId), input)),
  effectRoute("GET", /^\/api\/bots\/([^/]+)\/memory-snapshots$/, ({ app }, id) => app.listBotMemorySnapshots(decodeURIComponent(id))),
  effectRoute("GET", /^\/api\/bots\/([^/]+)\/memory-snapshots\/([^/]+)$/, ({ app }, id, snapshotId) => app.getBotMemorySnapshot(decodeURIComponent(id), decodeURIComponent(snapshotId))),
  effectRoute("POST", /^\/api\/bots\/([^/]+)\/memory-snapshots\/([^/]+)\/restore$/, ({ app }, id, snapshotId) => app.restoreBotMemorySnapshot(decodeURIComponent(id), decodeURIComponent(snapshotId))),
  effectRoute("GET", /^\/api\/bots\/([^/]+)\/memory-curation$/, ({ app }, id) => app.getBotMemoryCuration(decodeURIComponent(id))),
  bodyRoute("PATCH", /^\/api\/bots\/([^/]+)\/memory-curation$/, BotMemoryCurationUpdateInput, ({ app }, id, input) =>
    app.updateBotMemoryCuration(decodeURIComponent(id), input)),
  effectRoute("POST", /^\/api\/bots\/([^/]+)\/memory-curation\/run$/, ({ app }, id) => app.runBotMemoryCuration(decodeURIComponent(id))),
  effectRoute("GET", /^\/api\/bots\/([^/]+)\/memories$/, ({ app }, id) =>
    app.listBotMemories(decodeURIComponent(id))
  ),
  effectRoute("DELETE", /^\/api\/bots\/([^/]+)\/memories$/, ({ app }, id) =>
    app.deleteBotMemories(decodeURIComponent(id))
  ),
  effectRoute("DELETE", /^\/api\/bots\/([^/]+)\/memories\/([^/]+)$/, ({ app }, id, memoryId) =>
    app.deleteBotMemories(decodeURIComponent(id), decodeURIComponent(memoryId))
  ),
  effectRoute("DELETE", /^\/api\/notification-devices\/([^/]+)$/, ({ app }, id) =>
    app.unregisterPushDevice(decodeURIComponent(id))
  ),
  bodyRoute(
    "POST",
    /^\/api\/channels\/([^/]+)\/read$/,
    MarkChannelReadInput,
    ({ app }, id, input) =>
      app.markChannelRead(
        decodeURIComponent(id),
        input.throughSequence,
        input.throughNotificationSequence
      )
  ),
  effectRoute("GET", "/api/client-runtime", ({ app }) => app.clientRuntime()),
  effectRoute("GET", "/api/bots", (ctx) =>
    ctx.app.listBots(
      ctx.url.searchParams.get("includeHidden") === "1",
      ownershipActorFromRouteContext(ctx)
    )
  ),
];
