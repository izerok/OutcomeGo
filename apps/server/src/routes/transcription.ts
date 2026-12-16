import { json } from "../http";
import { assertModelConfigWritable } from "../services/model-governance";
import type { RouteContext } from "./context";

/** Called only after owner authentication, or after internal control-token verification. */
export async function transcriptionRoutes({
  app,
  request,
  path,
}: RouteContext): Promise<Response | undefined> {
  if (path === "/api/server-settings/transcription") {
    if (request.method === "GET") {
      return json(await app.transcription.view());
    }
    if (request.method === "PUT") {
      assertModelConfigWritable("transcription_settings");
      return json(await app.transcription.save(await request.json().catch(() => null)));
    }
  }
  if (path === "/api/server-settings/transcription/models" && request.method === "POST") {
    assertModelConfigWritable("transcription_models");
    return json(await app.transcription.models(await request.json().catch(() => null)));
  }
  if (path === "/api/server-settings/transcription/check" && request.method === "POST") {
    assertModelConfigWritable("transcription_check");
    return json(await app.transcription.check());
  }
  if (path === "/api/transcriptions" && request.method === "POST") {
    return json(await app.transcription.transcribe(request));
  }
}
