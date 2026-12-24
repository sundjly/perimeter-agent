import { createElement, useEffect } from "react";
import type { FrameProps } from "./Frame";

export function Frame({ page, onReady }: FrameProps) {
	useEffect(onReady, []);
	return createElement("iframe", { ...(typeof page === "string" ? { src: page } : { src: URL.createObjectURL(new Blob([page.html], { type: "text/html" })) }), title: "TNA", style: { border: 0, flex: 1, width: "100%", height: "100%" } });
}
