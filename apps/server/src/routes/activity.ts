import { ApiError } from "@outcomego/contracts";
import { TASK_POLICY_FIELDS } from "@outcomego/contracts/task-policy";
import { json } from "../http";
import type { ActivityQuery, ActivityService } from "../services/activity-service";
import { ownershipActorFromRouteContext } from "../services/bot-ownership-guard";
import type { OutcomeService } from "../services/outcome-service";
import type { RouteContext } from "./context";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The window a caller may ask for is the one the owner's own setting accepts: one definition, in the policy metadata.
const WINDOW = TASK_POLICY_FIELDS.find((field) => field.key === "activity.recentCompletedHours")!;

const badRequest = (message: string) => new ApiError(400, "invalid_request", message);

function parseActivityQuery(params: URLSearchParams): ActivityQuery {
  const query: ActivityQuery = {};
  const botId = params.get("botId");
  if (botId !== null) {
    if (!UUID.test(botId)) throw badRequest("botId must be a UUID");
    query.botId = botId;
  }
  const includeAll = params.get("includeAll");
  if (includeAll !== null) {
    if (includeAll !== "true" && includeAll !== "false") throw badRequest("includeAll must be true or false");
    if (includeAll === "true") query.includeAll = true;
  }
  const recentHours = params.get("recentHours");
  if (recentHours !== null) {
    const hours = Number(recentHours);
    if (!/^\d+$/.test(recentHours) || hours < WINDOW.min! || hours > WINDOW.max!)
      throw badRequest(`recentHours must be a whole number from ${WINDOW.min} to ${WINDOW.max}`);
    query.recentHours = hours;
  }
  return query;
}

/**
 * The deployment owner's activity and queue. These routes are not reachable from bot tools.
 */
export const createActivityRoutes = (
  activity: ActivityService,
  todos?: Pick<OutcomeService, "ownerForSession" | "attention" | "digest"> & Partial<Pick<OutcomeService, "upcomingTodos">>,
) => async (context: RouteContext): Promise<Response | undefined> => {
  const { request, path, authMode, authenticatedSessionId, url } = context;
  const list = path === "/api/activity";
  const detail = path.match(/^\/api\/activity\/requests\/([^/]+)$/);
  const stop = path.match(/^\/api\/activity\/requests\/([^/]+)\/stop$/);
  const needsMe = path === "/api/needs-me";
  const panelOverview = path === "/api/activity/panel";
  const panelBot = path.match(/^\/api\/activity\/panel\/bots\/([^/]+)$/);
  const panelTask = path.match(/^\/api\/activity\/panel\/tasks\/([^/]+)$/);
  const panelTaskDismiss = path.match(/^\/api\/activity\/panel\/tasks\/([^/]+)\/dismiss$/);
  const panelApproval = path.match(/^\/api\/activity\/panel\/approvals\/([^/]+)\/(approve|reject|undo)$/);
  const foldedWork = path === "/api/plugin-work" && request.method === "GET";
  const acknowledgeWork = request.method === "POST" && path.match(/^\/api\/plugin-work\/([^/]+)\/acknowledge$/);
  if (stop && request.method === "POST") {
    if (authMode === "required" && !authenticatedSessionId) throw new ApiError(401, "unauthorized", "Sign in to OutcomeGo to continue");
    const requestRunId = stop[1]!;
    if (!UUID.test(requestRunId)) throw badRequest("Expected a UUID");
    return json(await activity.stopRequest(requestRunId), 200, { "cache-control": "no-store" });
  }
  if (!foldedWork && !acknowledgeWork && !((panelApproval || panelTaskDismiss) && request.method === "POST") && ((!list && !detail && !needsMe && !panelOverview && !panelBot && !panelTask) || request.method !== "GET")) return undefined;
  if (authMode === "required" && !authenticatedSessionId) throw new ApiError(401, "unauthorized", "Sign in to OutcomeGo to continue");
  const ownerId = await todos?.ownerForSession(authMode, authenticatedSessionId);
  if (acknowledgeWork) {
    const workId = acknowledgeWork[1]!;
    if (!UUID.test(workId)) throw badRequest("Expected a UUID");
    const body = await request.json().catch(() => null) as { revision?: unknown } | null;
    const revision = body?.revision;
    if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0 || revision > 2_147_483_647) {
      throw badRequest("revision must be a non-negative integer");
    }
    return json(await activity.acknowledgePluginWork(workId, revision, ownerId ?? undefined), 200, { "cache-control": "no-store" });
  }
  if (foldedWork) {
    const requestRunIds = url.searchParams.getAll("requestRunId");
    const outcomeIds = url.searchParams.getAll("outcomeId");
    const id = requestRunIds[0] ?? outcomeIds[0];
    if (requestRunIds.length + outcomeIds.length !== 1 || !id || !UUID.test(id)) {
      throw badRequest("Provide one requestRunId or outcomeId UUID");
    }
    const target = requestRunIds.length ? { requestRunId: id } : { outcomeId: id };
    const query = { ...parseActivityQuery(url.searchParams), ...(ownerId ? { ownerId } : {}) };
    return json(await activity.foldedPluginWork(target, query), 200, { "cache-control": "no-store" });
  }
  if (needsMe) {
    const actor = ownershipActorFromRouteContext(context);
    const response = await activity.needsMe(undefined, ownerId ?? undefined, actor);
    if (ownerId && todos) {
      const [attention, upcoming, digest] = await Promise.allSettled([
        todos.attention(ownerId),
        todos.upcomingTodos ? todos.upcomingTodos(ownerId) : Promise.resolve(undefined),
        todos.digest(ownerId),
      ]);
      if (attention.status === "fulfilled") response.todos = attention.value;
      else console.error("todo-attention", attention.reason);
      if (upcoming.status === "fulfilled" && upcoming.value !== undefined) response.upcomingTodos = upcoming.value;
      else if (upcoming.status === "rejected") console.error("todo-upcoming", upcoming.reason);
      if (digest.status === "fulfilled") response.todoDigest = digest.value;
      else console.error("todo-digest", digest.reason);
    }
    return json(response, 200, { "cache-control": "no-store" });
  }
  // Panel reads and approval decisions carry the caller's ownership actor;
  // the panel service checks it against the bot behind each record with
  // the same guard the bot routes use. Personal bots are unaffected.
  if (panelApproval) {
    const approvalId = panelApproval[1]!;
    if (!UUID.test(approvalId)) throw badRequest("Expected a UUID");
    const action = panelApproval[2] as "approve" | "reject" | "undo";
    const actor = ownershipActorFromRouteContext(context);
    return json(await activity.panel.decideApproval(approvalId, action, ownerId ?? undefined, new Date(), actor), 200, { "cache-control": "no-store" });
  }
  if (panelTaskDismiss) {
    const taskId = panelTaskDismiss[1]!;
    if (!UUID.test(taskId)) throw badRequest("Expected a UUID");
    const actor = ownershipActorFromRouteContext(context);
    return json(await activity.panel.dismissTask(taskId, actor), 200, { "cache-control": "no-store" });
  }
  if (panelOverview) {
    const actor = ownershipActorFromRouteContext(context);
    return json(await activity.panel.overview(ownerId ?? undefined, new Date(), actor), 200, { "cache-control": "no-store" });
  }
  if (panelBot) {
    const botId = panelBot[1]!;
    if (!UUID.test(botId)) throw badRequest("Expected a UUID");
    const actor = ownershipActorFromRouteContext(context);
    const view = await activity.panel.botPanel(botId, ownerId ?? undefined, new Date(), actor);
    if (!view) throw new ApiError(404, "bot_not_found", "No active bot has this ID");
    return json(view, 200, { "cache-control": "no-store" });
  }
  if (panelTask) {
    const taskId = panelTask[1]!;
    if (!UUID.test(taskId)) throw badRequest("Expected a UUID");
    const actor = ownershipActorFromRouteContext(context);
    const view = await activity.panel.taskDetail(taskId, ownerId ?? undefined, new Date(), actor);
    if (!view) throw new ApiError(404, "task_not_found", "No task has this ID");
    return json(view, 200, { "cache-control": "no-store" });
  }
  if (list) return json(await activity.list({ ...parseActivityQuery(url.searchParams), ...(ownerId ? { ownerId } : {}) }), 200, { "cache-control": "no-store" });
  const requestRunId = detail![1]!;
  if (!UUID.test(requestRunId)) throw badRequest("Expected a UUID");
  const view = await activity.requestDetail(requestRunId, undefined, ownerId ?? undefined);
  if (!view) throw new ApiError(404, "request_not_found", "No tracked request has this ID");
  return json(view, 200, { "cache-control": "no-store" });
};
