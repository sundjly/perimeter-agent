// perimeter 桌面壳：纯显示壳，只加载网关或 TNA 上已有的 PWA。代码与状态留在 Data Plane。
//
// 页面按 Untrusted 处理：调不到任何 Go 方法，无 Go 绑定、不能下载文件到本机、
// 只能在白名单源（网关 + IdP）内导航，其余链接交给系统浏览器。
package main

import (
	"cmp"
	"flag"
	"log"
	"os"
	"slices"
	"strconv"
	"sync/atomic"

	"github.com/egoist/mygo"
)

// 企业分发时可在构建期写入：MYGO_LDFLAGS="-X main.gatewayURL=https://gw.corp -X main.allowOrigins=https://idp.corp -X main.appKind=tna"
var gatewayURL, allowOrigins, appKind string

func env(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func main() {
	rawURL := flag.String("url", env("PERIMETER_URL", gatewayURL), "网关地址（https；http 仅限回环地址）")
	allow := flag.String("allow-origin", env("PERIMETER_ALLOW_ORIGINS", allowOrigins), "额外允许导航的源（OIDC IdP），逗号分隔")
	kind := flag.String("app", env("PERIMETER_APP", cmp.Or(appKind, appGateway)), "加载的是哪种网页：gateway（会话）或 tna（任务）")
	flag.Parse()
	cfg, err := newConfig(*rawURL, *allow, *kind)
	if err != nil {
		log.Fatal(err)
	}
	if !mygo.App.RequestSingleInstanceLock() {
		return
	}
	mygo.App.SetLanguages("en", "zh-Hans")
	mygo.App.WhenReady(func() { open(cfg) })
	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}

func open(cfg config) {
	win := mygo.NewWindow(mygo.WindowOptions{
		Title:    cfg.title(),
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
	lang := firstLang(mygo.App.PreferredLanguages())
	setMenu(cfg, win, lang)

	// 页面里换了语言，菜单跟着换；IdP 等别的页面不算。Eval 要等页面回话，不能占着主线程。
	onPage := func() bool { o, err := origin(page.URL()); return err == nil && o == cfg.gateway }
	var asking atomic.Bool
	followLang := func() {
		if !onPage() || !asking.CompareAndSwap(false, true) {
			return
		}
		go func() {
			defer asking.Store(false)
			tag, err := page.Eval("document.documentElement.lang")
			if err != nil {
				return
			}
			next, ok := "", false
			if s, isText := tag.(string); isText {
				next, ok = menuLang(s)
			}
			if !ok {
				return
			}
			mygo.RunOnMain(func() {
				if next != lang {
					lang = next
					setMenu(cfg, win, lang)
				}
			})
		}()
	}
	page.OnDidFinishLoad(followLang)
	// 待处理的件数网页写在标题里，壳把它放到程序坞或任务栏图标上
	page.OnPageTitleUpdated(func(e *mygo.TitleEvent) {
		if onPage() {
			mygo.App.SetBadgeCount(badgeCount(e.Title))
		}
		followLang()
	})
	page.OnDidNavigate(func(string) {
		if !onPage() {
			mygo.App.SetBadgeCount(0)
		}
	})
}

func setMenu(cfg config, win *mygo.Window, lang string) {
	page := win.Page()
	run := func(e entry) func(*mygo.MenuItem, *mygo.Window) {
		return func(*mygo.MenuItem, *mygo.Window) {
			win.Show()
			o, err := origin(page.URL())
			if e.hash != "" && err == nil && o == cfg.gateway {
				// 只换 hash 不重新加载：TNA 的登录令牌只在页面内存里，一加载就要重新登录
				go page.Eval("location.hash = " + strconv.Quote(e.hash))
				return
			}
			_ = page.LoadURL(cfg.target(e))
		}
	}
	var items []*mygo.MenuItem
	for _, e := range entries[cfg.app] {
		if e.separator {
			items = append(items, &mygo.MenuItem{Type: mygo.MenuItemSeparator})
			continue
		}
		items = append(items, &mygo.MenuItem{Label: e.label.in(lang), Accelerator: e.accelerator, Click: run(e)})
	}
	items = append(items, &mygo.MenuItem{Label: homeEntry.label.in(lang), Click: run(homeEntry)}, &mygo.MenuItem{Role: mygo.RoleReload})
	mygo.App.SetMenu(mygo.NewMenu([]*mygo.MenuItem{
		{Role: mygo.RoleAppMenu},
		{Role: mygo.RoleEditMenu},
		{Label: menuTitle[cfg.app].in(lang), Submenu: items},
		// 浏览器自带的缩放和全屏，壳里也要有
		{Label: viewTitle.in(lang), Submenu: []*mygo.MenuItem{
			{Role: mygo.RoleResetZoom}, {Role: mygo.RoleZoomIn}, {Role: mygo.RoleZoomOut},
			{Type: mygo.MenuItemSeparator},
			{Role: mygo.RoleToggleFullScreen},
		}},
		{Role: mygo.RoleWindowMenu},
	}))
}
