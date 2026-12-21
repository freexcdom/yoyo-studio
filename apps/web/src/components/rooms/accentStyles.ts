import type { RoomMemberAccent } from "~/state/rooms/types";

export const ROOM_MEMBER_ACCENTS: readonly RoomMemberAccent[] = [
  "blue",
  "emerald",
  "violet",
  "amber",
  "rose",
  "cyan",
  "indigo",
  "orange",
];

export function pickMemberAccent(index: number): RoomMemberAccent {
  return ROOM_MEMBER_ACCENTS[Math.abs(index) % ROOM_MEMBER_ACCENTS.length] ?? "blue";
}
