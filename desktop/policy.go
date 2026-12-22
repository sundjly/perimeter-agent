package main

import (
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
)

// origin 返回 scheme://host[:port]（小写、省略默认端口）。只接受 https；http 仅限回环地址（本机 demo）。
func origin(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", err
	}
	scheme, host, port := strings.ToLower(u.Scheme), strings.ToLower(u.Hostname()), u.Port()
	if host == "" || u.User != nil {
		return "", errors.New("URL 缺少主机名或携带用户信息")
	}
	ip := net.ParseIP(host)
	if scheme != "https" && !(scheme == "http" && (host == "localhost" || ip != nil && ip.IsLoopback())) {
		return "", fmt.Errorf("只允许 https（http 仅限回环地址）：%s://%s", scheme, host)
	}
	if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		port = ""
	}
	if port != "" {
		host = net.JoinHostPort(host, port)
	} else if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return scheme + "://" + host, nil
}

type config struct {
	url     string          // 启动页
	gateway string          // 网关源
	allowed map[string]bool // 允许导航的源：网关 + IdP
}

func newConfig(rawURL, extraOrigins string) (config, error) {
	if rawURL == "" {
		return config{}, errors.New("缺少网关地址：-url 或环境变量 PERIMETER_URL")
	}
	gateway, err := origin(rawURL)
	if err != nil {
		return config{}, fmt.Errorf("网关地址无效：%w", err)
	}
	c := config{url: rawURL, gateway: gateway, allowed: map[string]bool{gateway: true}}
	for _, item := range strings.Split(extraOrigins, ",") {
		if item = strings.TrimSpace(item); item == "" {
			continue
		}
		o, err := origin(item)
		if err != nil {
			return config{}, fmt.Errorf("放行源无效：%w", err)
		}
		c.allowed[o] = true
	}
	return c, nil
}

func (c config) mayNavigate(raw string) bool {
	o, err := origin(raw)
	return err == nil && c.allowed[o]
}

// isWeb 决定被拦下的链接能否交给系统浏览器：file:、自定义 scheme 一律不交出去。
func isWeb(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && (u.Scheme == "https" || u.Scheme == "http")
}
