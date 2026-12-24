import { getLocales } from "expo-localization";
import { resolveLang, setLang } from "../../../web/tna/i18n.js";
import { UI_EN } from "../../../web/tna/locale-en.js";
import { APP_EN } from "./locale-en.ts";
import type { Settings } from "./core/store.ts";

// 和网页共用一张词典，这里只补手机上才有的话
Object.assign(UI_EN, APP_EN);

export const applyLang = (choice: Settings["lang"]): void => setLang(resolveLang(choice, getLocales()[0]?.languageTag ?? "en"));
