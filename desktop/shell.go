package main

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// 壳加载的两种网页：网关会话页，和 TNA 任务页。菜单按它们各自有的功能来。
const (
	appGateway = "gateway"
	appTNA     = "tna"
)

// text 是一句中英文案。加语言时编译器会指出每一处要补的地方。
type text struct{ zh, en string }

func (t text) in(lang string) string {
	if lang == "en" {
		return t.en
	}
	return t.zh
}

// entry 是一个菜单项：hash 是页面自己的路由（页面认得的动作或页面），path 是要重新加载的地址。
type entry struct {
	label       text
	hash, path  string
	accelerator string
	separator   bool
}

var (
	viewTitle = text{"显示", "View"}
	menuTitle = map[string]text{appGateway: {"会话", "Session"}, appTNA: {"任务", "Tasks"}}
	entries   = map[string][]entry{
		// 壳没有地址栏：生产环境 OIDC 登录从这里进入（demo 网关无此路由）
		appGateway: {{label: text{"登录（OIDC）", "Sign In (OIDC)"}, path: "/auth/oidc/login"}},
		appTNA: {
			{label: text{"交办新任务", "New Task"}, hash: "#/new", accelerator: "CmdOrCtrl+N"},
			{label: text{"搜索…", "Search…"}, hash: "#/search", accelerator: "CmdOrCtrl+K"},
			{separator: true},
			{label: text{"收件箱", "Inbox"}, hash: "#/inbox", accelerator: "CmdOrCtrl+1"},
			{label: text{"记忆库", "Memory"}, hash: "#/memory", accelerator: "CmdOrCtrl+2"},
			{label: text{"驾驶舱", "Cockpit"}, hash: "#/cockpit", accelerator: "CmdOrCtrl+3"},
			{label: text{"观测", "Observability"}, hash: "#/observe", accelerator: "CmdOrCtrl+4"},
			{separator: true},
			{label: text{"设置…", "Settings…"}, hash: "#/settings", accelerator: "CmdOrCtrl+,"},
		},
	}
	homeEntry = entry{label: text{"回到首页", "Go to Home Page"}}
)

func checkApp(name string) error {
	if _, ok := entries[name]; !ok {
		return fmt.Errorf("不认识的应用 %q：只能是 %s 或 %s", name, appGateway, appTNA)
	}
	return nil
}

// menuLang 把系统语言标签（如 zh-Hans-CN）或页面的 lang 归到壳有的两种；认不出来时 ok 为假。
func menuLang(tag string) (lang string, ok bool) {
	primary, _, _ := strings.Cut(strings.ToLower(tag), "-")
	if primary == "zh" || primary == "en" {
		return primary, true
	}
	return "en", false
}

func firstLang(tags []string) string {
	for _, tag := range tags {
		if lang, ok := menuLang(tag); ok {
			return lang
		}
	}
	return "en"
}

var titleCount = regexp.MustCompile(`^\((\d{1,4})\) `)

// badgeCount 从网页标题「(3) …」里取待处理的件数；页面不可信，只认这一种写法。
func badgeCount(title string) int {
	if m := titleCount.FindStringSubmatch(title); m != nil {
		n, _ := strconv.Atoi(m[1])
		return n
	}
	return 0
}
