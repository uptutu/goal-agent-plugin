import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

import { deliveryReportRpc } from "../shared/delivery-rpc";
import { buildDeliveryReport } from "./delivery/report";
import type { StateStore } from "./state/store";

export type DeliveryApiServices = {
  store: StateStore;
};

export type DeliveryApiResolver =
  | DeliveryApiServices
  | ((context: PluginHandlerContext) => DeliveryApiServices | Promise<DeliveryApiServices>);

export function registerDeliveryApi(server: PluginServerContext, services: DeliveryApiResolver) {
  server.handle(deliveryReportRpc, async (input, context) => {
    const resolved = typeof services === "function" ? await services(context) : services;
    return buildDeliveryReport(resolved.store, input.workspaceId, input.goalId);
  });
}
