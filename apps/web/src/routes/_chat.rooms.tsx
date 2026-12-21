import { createFileRoute } from "@tanstack/react-router";

import { RoomsPage, type RoomViewMode } from "../components/rooms/RoomsPage";
import {
  isLatchedStandaloneRoomsWindow,
  parseStandaloneSearchFlag,
} from "../components/rooms/roomsEntrance";
import { useRoomsController } from "../state/rooms/useRoomsController";

function parseRoomView(value: unknown): RoomViewMode | undefined {
  return value === "timeline" || value === "compare" || value === "office" ? value : undefined;
}

export const Route = createFileRoute("/_chat/rooms")({
  validateSearch: (
    search: Record<string, unknown>,
  ): { room?: string; view?: RoomViewMode; standalone?: true } => {
    const room = typeof search.room === "string" && search.room ? search.room : undefined;
    const view = parseRoomView(search.view);
    const standalone = parseStandaloneSearchFlag(search.standalone);
    return {
      ...(room ? { room } : {}),
      ...(view && view !== "timeline" ? { view } : {}),
      ...(standalone ? { standalone: true } : {}),
    };
  },
  component: RoomsRoute,
});

function RoomsRoute() {
  const { room, view, standalone } = Route.useSearch();
  const navigate = Route.useNavigate();
  const isStandalone = isLatchedStandaloneRoomsWindow() || standalone === true;
  const controller = useRoomsController(room, view, isStandalone);
  return (
    <RoomsPage
      controller={controller}
      viewMode={view ?? "timeline"}
      standalone={isStandalone}
      onChangeViewMode={(nextView) => {
        void navigate({
          search: (prev) => ({
            ...(prev.room ? { room: prev.room } : {}),
            ...(nextView !== "timeline" ? { view: nextView } : {}),
            ...(isStandalone || prev.standalone ? { standalone: true } : {}),
          }),
          replace: false,
        });
      }}
    />
  );
}
