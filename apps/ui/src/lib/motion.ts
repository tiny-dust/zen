/** 每次操作都读取当前偏好，系统切换后无需重新打开窗口。 */
export function reducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** CSS 不能覆盖 scrollTo 或 scrollIntoView 显式指定的平滑滚动。 */
export function userScrollBehavior(): ScrollBehavior {
  return reducedMotion() ? "instant" : "smooth";
}
