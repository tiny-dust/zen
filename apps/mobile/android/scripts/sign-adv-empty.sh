#!/usr/bin/env bash
# 小米 ADV「含签名的 APK 空包」签名：把小米平台下载的空包用 Vela 发布密钥重签，不改内容。
# 用法：apps/mobile/android/scripts/sign-adv-empty.sh <小米平台空包> [输出路径]
set -euo pipefail

INPUT="${1:-}"
OUTPUT="${2:-$PWD/vela-adv-verification.apk}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PROPS="$ROOT/keystore.properties"

[ -n "$INPUT" ] || { echo "用法: $0 <小米平台下载的空包 .apk> [输出路径]" >&2; exit 1; }
[ -f "$INPUT" ] || { echo "找不到输入文件: $INPUT" >&2; exit 1; }
[ -f "$PROPS" ] || { echo "缺少 $PROPS（发布签名配置）" >&2; exit 1; }

SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
BUILD_TOOLS="$(ls -d "$SDK"/build-tools/* 2>/dev/null | sort -V | tail -1)"
[ -n "$BUILD_TOOLS" ] || { echo "找不到 Android build-tools" >&2; exit 1; }

storeFile="$(sed -n 's/^storeFile=//p' "$PROPS")"
storePassword="$(sed -n 's/^storePassword=//p' "$PROPS")"
keyAlias="$(sed -n 's/^keyAlias=//p' "$PROPS")"
keyPassword="$(sed -n 's/^keyPassword=//p' "$PROPS")"
KEYSTORE="$ROOT/$storeFile"
[ -f "$KEYSTORE" ] || { echo "找不到 keystore: $KEYSTORE" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# 先清掉平台空包自带的旧签名，避免 v1/v2 混合签名校验失败
cp "$INPUT" "$work/unsigned.apk"
zip -q -d "$work/unsigned.apk" 'META-INF/*' >/dev/null 2>&1 || true

"$BUILD_TOOLS/zipalign" -f -p 4 "$work/unsigned.apk" "$work/aligned.apk"
"$BUILD_TOOLS/apksigner" sign \
  --ks "$KEYSTORE" --ks-key-alias "$keyAlias" \
  --ks-pass "pass:$storePassword" --key-pass "pass:$keyPassword" \
  --v1-signing-enabled false --v2-signing-enabled true --v3-signing-enabled false --v4-signing-enabled false \
  --out "$OUTPUT" "$work/aligned.apk"

echo "已生成: $OUTPUT"
echo "包名: $("$BUILD_TOOLS/aapt" dump badging "$OUTPUT" | sed -n "s/^package: name='\([^']*\)'.*/\1/p")"
echo "签名: $("$BUILD_TOOLS/apksigner" verify --print-certs "$OUTPUT" | sed -n 's/.*certificate SHA-256 digest: //p' | head -1)"
