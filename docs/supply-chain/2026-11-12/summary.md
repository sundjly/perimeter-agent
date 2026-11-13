# 供应链扫描门禁简表

> **已取代**：本目录的扫描/冒烟证据只对 2026-11-12 旧镜像有效；W22（protected-push-approval）
> 源码变更后控制面镜像已重建（ImageID `ac8a9beafa1b…`），当前有效证据见
> [2026-11-13](../2026-11-13/)（同日覆盖制，绑定最终 ImageID）。

- 判定：**PASS**（UTC 2026-11-12；豁免命中 4 条）

## 各目标统计

| 目标 | 包证据 | CRITICAL | HIGH | MEDIUM | LOW | UNKNOWN |
|---|---|---|---|---|---|---|
| control-plane | 295 | 1 | 112 | 143 | 143 | 13 |
| sandbox | 31 | 0 | 0 | 1 | 0 | 0 |
| vendor | 1 | 0 | 0 | 0 | 0 | 0 |

## HIGH/CRITICAL 明细

| 目标 | ID | 包 | 安装版本 | 修复版本 | 严重度 | 豁免 |
|---|---|---|---|---|---|---|
| control-plane | CVE-2023-45853 | zlib1g | 1:1.2.13.dfsg-1 | （无） | CRITICAL | 是 |
| control-plane | CVE-2023-2953 | libldap-2.5-0 | 2.5.13+dfsg-5 | （无） | HIGH | 否 |
| control-plane | CVE-2025-69720 | libtinfo6 | 6.4-4 | （无） | HIGH | 否 |
| control-plane | CVE-2025-69720 | ncurses-base | 6.4-4 | （无） | HIGH | 否 |
| control-plane | CVE-2025-69720 | ncurses-bin | 6.4-4 | （无） | HIGH | 否 |
| control-plane | CVE-2026-105437 | git | 1:2.39.5-0+deb12u3 | （无） | HIGH | 是 |
| control-plane | CVE-2026-105437 | git-man | 1:2.39.5-0+deb12u3 | （无） | HIGH | 是 |
| control-plane | CVE-2026-107364 | libgssapi-krb5-2 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-107364 | libk5crypto3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-107364 | libkrb5-3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-107364 | libkrb5support0 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-111760 | git | 1:2.39.5-0+deb12u3 | （无） | HIGH | 是 |
| control-plane | CVE-2026-111760 | git-man | 1:2.39.5-0+deb12u3 | （无） | HIGH | 是 |
| control-plane | CVE-2026-112315 | libgssapi-krb5-2 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112315 | libk5crypto3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112315 | libkrb5-3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112315 | libkrb5support0 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112316 | libgssapi-krb5-2 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112316 | libk5crypto3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112316 | libkrb5-3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112316 | libkrb5support0 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112317 | libgssapi-krb5-2 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112317 | libk5crypto3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112317 | libkrb5-3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112317 | libkrb5support0 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112318 | libgssapi-krb5-2 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112318 | libk5crypto3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112318 | libkrb5-3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112318 | libkrb5support0 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112319 | libgssapi-krb5-2 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112319 | libk5crypto3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112319 | libkrb5-3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112319 | libkrb5support0 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112320 | libgssapi-krb5-2 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112320 | libk5crypto3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112320 | libkrb5-3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112320 | libkrb5support0 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112321 | libgssapi-krb5-2 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112321 | libk5crypto3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112321 | libkrb5-3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112321 | libkrb5support0 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112322 | libgssapi-krb5-2 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112322 | libk5crypto3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112322 | libkrb5-3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112322 | libkrb5support0 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112323 | libgssapi-krb5-2 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112323 | libk5crypto3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112323 | libkrb5-3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-112323 | libkrb5support0 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-113351 | libexpat1 | 2.5.0-1+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-114466 | git | 1:2.39.5-0+deb12u3 | （无） | HIGH | 是 |
| control-plane | CVE-2026-114466 | git-man | 1:2.39.5-0+deb12u3 | （无） | HIGH | 是 |
| control-plane | CVE-2026-115506 | libexpat1 | 2.5.0-1+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-117610 | libexpat1 | 2.5.0-1+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-118370 | libexpat1 | 2.5.0-1+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-118380 | libgssapi-krb5-2 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-118380 | libk5crypto3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-118380 | libkrb5-3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-118380 | libkrb5support0 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-119079 | libgssapi-krb5-2 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-119079 | libk5crypto3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-119079 | libkrb5-3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-119079 | libkrb5support0 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-12064 | libcurl3-gnutls | 7.88.1-10+deb12u15 | （无） | HIGH | 否 |
| control-plane | CVE-2026-16742 | libsystemd0 | 252.39-1~deb12u2 | （无） | HIGH | 否 |
| control-plane | CVE-2026-16742 | libudev1 | 252.39-1~deb12u2 | （无） | HIGH | 否 |
| control-plane | CVE-2026-41992 | gzip | 1.12-1 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | bsdutils | 1:2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | libblkid1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | libmount1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | libsmartcols1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | libuuid1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | mount | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | util-linux | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | util-linux-extra | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | bsdutils | 1:2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | libblkid1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | libmount1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | libsmartcols1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | libuuid1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | mount | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | util-linux | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | util-linux-extra | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-54369 | libacl1 | 2.3.1-3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-56851 | golang.org/x/text | v0.40.0 | 0.41.0 | HIGH | 是 |
| control-plane | CVE-2026-6276 | libcurl3-gnutls | 7.88.1-10+deb12u15 | （无） | HIGH | 否 |
| control-plane | CVE-2026-71199 | libgssapi-krb5-2 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-71199 | libk5crypto3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-71199 | libkrb5-3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-71199 | libkrb5support0 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-71200 | libgssapi-krb5-2 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-71200 | libk5crypto3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-71200 | libkrb5-3 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-71200 | libkrb5support0 | 1.20.1-2+deb12u5 | （无） | HIGH | 否 |
| control-plane | CVE-2026-76844 | zlib1g | 1:1.2.13.dfsg-1 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | bsdutils | 1:2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | libblkid1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | libmount1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | libsmartcols1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | libuuid1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | mount | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | util-linux | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | util-linux-extra | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78661 | golang.org/x/net | v0.57.0 | 0.62.0 | HIGH | 是 |
| control-plane | CVE-2026-78669 | golang.org/x/net | v0.57.0 | 0.60.0 | HIGH | 是 |
| control-plane | CVE-2026-8286 | libcurl3-gnutls | 7.88.1-10+deb12u15 | （无） | HIGH | 否 |
| control-plane | CVE-2026-8458 | libcurl3-gnutls | 7.88.1-10+deb12u15 | （无） | HIGH | 否 |
| control-plane | CVE-2026-85091 | zlib1g | 1:1.2.13.dfsg-1 | （无） | HIGH | 否 |
| control-plane | CVE-2026-8927 | libcurl3-gnutls | 7.88.1-10+deb12u15 | （无） | HIGH | 否 |
| control-plane | CVE-2026-9538 | libperl5.36 | 5.36.0-7+deb12u4 | （无） | HIGH | 否 |
| control-plane | CVE-2026-9538 | perl | 5.36.0-7+deb12u4 | （无） | HIGH | 否 |
| control-plane | CVE-2026-9538 | perl-base | 5.36.0-7+deb12u4 | （无） | HIGH | 否 |
| control-plane | CVE-2026-9538 | perl-modules-5.36 | 5.36.0-7+deb12u4 | （无） | HIGH | 否 |
