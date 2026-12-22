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
	c, err := newConfig("https://gw.corp/", " https://idp.corp/authorize , ")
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
		if _, err := newConfig(c[0], c[1]); err == nil {
			t.Errorf("newConfig(%q, %q) 应失败", c[0], c[1])
		}
	}
}
