package main

import "testing"

func TestOrigin(t *testing.T) {
	for raw, want := range map[string]string{
		"https://GW.corp:443/a?b=1":    "https://gw.corp",
		"https://gw.corp:8443/":        "https://gw.corp:8443",
		"http://127.0.0.1:3000/#token": "http://127.0.0.1:3000",
		"http://localhost:80/":         "http://localhost",
		"http://[::1]:3000/":           "http://[::1]:3000",
	} {
		if got, err := origin(raw); err != nil || got != want {
			t.Errorf("origin(%q) = %q, %v；应为 %q", raw, got, err, want)
		}
	}
	for _, raw := range []string{"", "http://gw.corp/", "http://127.0.0.1.evil.com/", "file:///etc/passwd", "javascript:alert(1)", "https://user@gw.corp/", "/relative"} {
		if got, err := origin(raw); err == nil {
			t.Errorf("origin(%q) = %q，应拒绝", raw, got)
		}
	}
}

func TestNavigationAllowlist(t *testing.T) {
	c, err := newConfig("https://gw.corp/", " https://idp.corp/authorize , ", appGateway)
	if err != nil {
		t.Fatal(err)
	}
	for url, want := range map[string]bool{
		"https://gw.corp/auth/oidc/callback?code=1": true,
		"https://idp.corp/login":                    true,
		"https://gw.corp.evil.com/":                 false,
		"https://gw.corp:8443/":                     false,
		"http://gw.corp/":                           false,
		"https://github.com/":                       false,
	} {
		if c.mayNavigate(url) != want {
			t.Errorf("mayNavigate(%q) 应为 %v", url, want)
		}
	}
	if isWeb("file:///tmp/x") || !isWeb("https://github.com/") {
		t.Error("只有 http(s) 链接可交给系统浏览器")
	}
}

func TestConfigRejectsBadInput(t *testing.T) {
	for _, c := range [][2]string{{"", ""}, {"http://gw.corp", ""}, {"https://gw.corp", "http://idp.corp"}} {
		if _, err := newConfig(c[0], c[1], appGateway); err == nil {
			t.Errorf("newConfig(%q, %q) 应失败", c[0], c[1])
		}
	}
}

func TestAppKind(t *testing.T) {
	if _, err := newConfig("https://gw.corp/", "", "browser"); err == nil {
		t.Error("不认识的应用应拒绝")
	}
	c, err := newConfig("https://tna.corp/tna/#/task/t-1", "", appTNA)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		e    entry
		want string
	}{
		{entry{hash: "#/new"}, "https://tna.corp/tna/#/new"},
		{homeEntry, "https://tna.corp/tna/"},
		{entry{path: "/auth/oidc/login"}, "https://tna.corp/auth/oidc/login"},
	} {
		if got := c.target(tc.e); got != tc.want {
			t.Errorf("target = %q，应为 %q", got, tc.want)
		}
	}
}

func TestMenuTexts(t *testing.T) {
	texts := []text{viewTitle, homeEntry.label}
	for app, list := range entries {
		texts = append(texts, menuTitle[app])
		keys := map[string]bool{}
		for _, e := range list {
			if e.separator {
				continue
			}
			texts = append(texts, e.label)
			if e.accelerator != "" && keys[e.accelerator] {
				t.Errorf("快捷键重复：%s", e.accelerator)
			}
			keys[e.accelerator] = true
			if (e.hash == "") == (e.path == "") {
				t.Errorf("%s 要么换 hash 要么加载地址", e.label.zh)
			}
		}
	}
	for _, x := range texts {
		if x.zh == "" || x.en == "" || x.in("zh") == x.in("en") {
			t.Errorf("缺译文：%+v", x)
		}
	}
}

func TestMenuLang(t *testing.T) {
	for want, tags := range map[string][]string{"zh": {"fr-FR", "zh-Hans-CN", "en-US"}, "en": {"en-GB", "zh-Hans"}} {
		if got := firstLang(tags); got != want {
			t.Errorf("firstLang(%v) = %q，应为 %q", tags, got, want)
		}
	}
	if got := firstLang(nil); got != "en" {
		t.Errorf("没有认识的语言时应为 en，得到 %q", got)
	}
	if _, ok := menuLang("<script>"); ok {
		t.Error("页面给的乱七八糟的 lang 不该算数")
	}
}

func TestBadgeCount(t *testing.T) {
	for title, want := range map[string]int{"(3) 收件箱 · TNA": 3, "收件箱 · TNA": 0, "(0) x": 0, "(99999) x": 0, "修复 (2) 处": 0, "(-1) x": 0} {
		if got := badgeCount(title); got != want {
			t.Errorf("badgeCount(%q) = %d，应为 %d", title, got, want)
		}
	}
}
