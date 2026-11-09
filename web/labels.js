export const labels = { send: "发送", queue: "排队", steer: "插话", abort: "中止", allow: "批准", deny: "拒绝", pending: "需要人工审批", viewer: "只读", connected: "已连接", disconnected: "连接断开", loadOlder: "加载更早", loadOlderTools: "加载更早工具",
	// W8：H5 适配新增文案（app.js 不硬编码中文）
	reconnecting: "重连中 第{n}次", streaming: "生成中", inboxPrefix: "队列", secondsSuffix: "秒", noResponseDeny: "无人应答按拒绝处理", expired: "已过期 · 按拒绝处理", appTitle: "Perimeter Agent", clientsSuffix: "端", unshare: "取消共享",
	// W9：富渲染 / 待发队列 / 滚动跟随
	thinking: "思考过程", copyCode: "复制", copyOutput: "复制输出", jumpNew: "↓ 新消息", pendingSend: "待发送", pendingPrompt: "消息", cancel: "取消", pendingHint: "未连接：消息已暂存在本页内存，刷新即丢失，重连后自动发送", pendingFull: "待发队列已满（32 条上限），请取消部分后再试",
	// S11：服务端已受理、排队等待运行的输入（受理即可见，不等当前任务链跑完）
	queuedMessage: "已受理 · 排队中", queuedTruncated: "（已截断", queuedMore: "另有 {n} 条排队",
	// W10：PWA 离线外壳（浏览器断网 navigator.onLine === false 且 WS 连不上时状态栏显示）
	offline: "离线",
	// W17：session.end 入口（owner 专属）——二次确认语必须点名不可逆后果（停止执行并删除
	// 工作区 PVC）；终止横幅带服务端关闭原因串（区分「已终止」与「意图未落盘」）
	sessionEndConfirm: "确定结束会话？将停止执行并删除该会话的工作区 PVC，未推送改动不可恢复。此操作不可撤销。",
	sessionEnded: "会话已终止" };
