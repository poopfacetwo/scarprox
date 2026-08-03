importScripts("/controller/controller.sw.js?t=__SCRAMJET_SW_VERSION__");

addEventListener("fetch", (e) => {
	if ($scramjetController.shouldRoute(e)) {
		e.respondWith($scramjetController.route(e));
	}
});
