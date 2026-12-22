// perimeter 桌面壳：纯显示壳，只加载网关上已有的 PWA。代码与状态留在 Data Plane。
//
// 页面按 Untrusted 处理：调不到任何 Go 方法，无 Go 绑定、不能下载文件到本机、
// 只能在白名单源（网关 + IdP）内导航，其余链接交给系统浏览器。
package main

import (
	"flag"
	"log"
	"os"
	"slices"

	"github.com/egoist/mygo"
)

// 企业分发时可在构建期写入：MYGO_LDFLAGS="-X main.gatewayURL=https://gw.corp -X main.allowOrigins=https://idp.corp"
var gatewayURL, allowOrigins string

func env(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func main() {
	rawURL := flag.String("url", env("PERIMETER_URL", gatewayURL), "网关地址（https；http 仅限回环地址）")
	allow := flag.String("allow-origin", env("PERIMETER_ALLOW_ORIGINS", allowOrigins), "额外允许导航的源（OIDC IdP），逗号分隔")
	flag.Parse()
	cfg, err := newConfig(*rawURL, *allow)
	if err != nil {
		log.Fatal(err)
	}
	if !mygo.App.RequestSingleInstanceLock() {
		return
	}
	mygo.App.WhenReady(func() { open(cfg) })
	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}

func open(cfg config) {
	win := mygo.NewWindow(mygo.WindowOptions{
		Title:    "Perimeter",
		URL:      cfg.url,
		Width:    1200,
		Height:   800,
		StateKey: "main",
		Page:     mygo.PageOptions{Untrusted: true},
	})
	page := win.Page()
	page.OnWillNavigate(func(e *mygo.NavigateEvent) {
		if cfg.mayNavigate(e.URL) {
			return
		}
		e.PreventDefault()
		if e.UserInitiated && isWeb(e.URL) {
			go mygo.Shell.OpenExternal(e.URL)
		}
	})
	page.SetWindowOpenHandler(func(req mygo.WindowOpenRequest) *mygo.WindowOptions {
		if req.UserInitiated && isWeb(req.URL) {
			go mygo.Shell.OpenExternal(req.URL)
		}
		return nil
	})
	// 只给网关源「通知」权限（审批提醒）；摄像头、麦克风、定位一律拒绝。
	page.SetPermissionHandler(func(req mygo.PermissionRequest) bool {
		o, err := origin(req.Origin)
		return err == nil && o == cfg.gateway &&
			!slices.ContainsFunc(req.Permissions, func(p mygo.Permission) bool { return p != mygo.PermissionNotifications })
	})
	mygo.App.SetMenu(mygo.NewMenu([]*mygo.MenuItem{
		{Role: mygo.RoleAppMenu},
		{Role: mygo.RoleEditMenu},
		{Label: "会话", Submenu: []*mygo.MenuItem{
			// 壳没有地址栏：生产环境 OIDC 登录从这里进入（demo 网关无此路由）
			{Label: "登录（OIDC）", Click: func(*mygo.MenuItem, *mygo.Window) { _ = page.LoadURL(cfg.gateway + "/auth/oidc/login") }},
			{Label: "回到首页", Click: func(*mygo.MenuItem, *mygo.Window) { _ = page.LoadURL(cfg.url) }},
			{Role: mygo.RoleReload},
		}},
		{Role: mygo.RoleWindowMenu},
	}))
}
