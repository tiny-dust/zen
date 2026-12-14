import { createPinia } from "pinia";
import { createApp } from "vue";

import "@/assets/fonts/misans/MiSans.css";
import "@/assets/fonts/fonts.css";
import "@/styles.css";
import { useAppTheme } from "@/composables/useAppTheme";
import "./glass.css";
import RemoteApp from "./RemoteApp.vue";

// 手机端没有独立主题设置，沿用桌面的系统明暗监听与配色令牌。
useAppTheme().setThemeMode("system");

// shadcn 弹层原语（Select 等）通过 useOverlayGeometry 访问浏览器 store，未装 Pinia 会直接渲染失败。
createApp(RemoteApp).use(createPinia()).mount("#app");
