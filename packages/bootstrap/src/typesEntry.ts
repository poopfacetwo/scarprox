import type { Controller } from "@mercuryworkshop/scramjet-controller";
declare global {
	function initBootstrap(): Promise<Controller>;
}

export * from "./server";
export * from "./common";
export * from "./proxy-pool";
export * from "./proxy-agent";
