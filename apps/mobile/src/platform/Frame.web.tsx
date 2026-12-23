import { createElement, useEffect } from "react";
import type { FrameProps } from "./Frame";

export function Frame({ url, onReady }: FrameProps) {
	useEffect(onReady, []);
	return createElement("iframe", { src: url, title: "TNA", style: { border: 0, flex: 1, width: "100%", height: "100%" } });
}
