"use server";

import { StageError } from "@relay/core";
import { revalidatePath } from "next/cache";
import { viewerActor } from "@/lib/session";
import { clearWall, showOnWall } from "@/lib/wall";

export interface WallResult {
  ok: boolean;
  message?: string;
}

/** Put an asset on the wall as the signed-in viewer: alone (`replace`) or beside what is already up (`add`). */
export async function showOnWallAction(id: string, mode: "replace" | "add"): Promise<WallResult> {
  let by: string;
  try {
    by = await viewerActor();
  } catch {
    return { ok: false, message: "Your session has ended. Sign in again." };
  }
  try {
    await showOnWall({ assets: [id], by, mode });
  } catch (e) {
    return { ok: false, message: e instanceof StageError ? e.message : "The wall could not be changed." };
  }
  revalidatePath("/wall");
  revalidatePath("/hand");
  revalidatePath(`/assets/${id}`);
  return { ok: true };
}

/** Take everything off the wall: it goes back to the status. */
export async function clearWallAction(): Promise<WallResult> {
  let by: string;
  try {
    by = await viewerActor();
  } catch {
    return { ok: false, message: "Your session has ended. Sign in again." };
  }
  await clearWall(by);
  revalidatePath("/wall");
  revalidatePath("/hand");
  return { ok: true };
}
