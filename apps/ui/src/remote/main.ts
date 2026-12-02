import { createPinia } from "pinia";
import { createApp } from "vue";

import "@/assets/fonts/misans/MiSans.css";
import "@/assets/fonts/fonts.css";
import "@/styles.css";
import "./glass.css";
import RemoteApp from "./RemoteApp.vue";

// shadcn 弹层原语（Select 等）通过 useOverlayGeometry 访问浏览器 store，未装 Pinia 会直接渲染失败。
createApp(RemoteApp).use(createPinia()).mount("#app");
