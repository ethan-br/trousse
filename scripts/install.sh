#!/bin/sh
# Install Trousse on macOS or Linux.
# Override with TROUSSE_VERSION, TROUSSE_INSTALL_DIR, TROUSSE_REPO, and GITHUB_TOKEN or GH_TOKEN.
set -eu

die() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

checksum_of() {
  file=$1
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{ print $1 }'
    return 0
  fi
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{ print $1 }'
    return 0
  fi
  die "sha256sum or shasum is required to verify the download"
}

parse_release() {
  awk '
    BEGIN {
      tag = ""; message = ""; in_string = 0; escape = 0; string = ""
      depth = 0; expect_colon = 0; expect_value = 0; pending_key = ""
      in_assets = 0; assets_depth = -1; in_asset = 0; asset_depth = -1
      asset_name = ""; asset_url = ""
    }
    { data = data $0 "\n" }
    END {
      n = length(data)
      for (i = 1; i <= n; i++) {
        c = substr(data, i, 1)
        if (in_string) {
          if (escape) {
            if (c == "n") string = string "\n"
            else if (c == "r") string = string "\r"
            else if (c == "t") string = string "\t"
            else string = string c
            escape = 0
          } else if (c == "\\") escape = 1
          else if (c == "\"") {
            in_string = 0
            if (expect_value) {
              if (depth == 1 && pending_key == "tag_name") tag = string
              else if (depth == 1 && pending_key == "message") message = string
              else if (in_asset && depth == asset_depth && pending_key == "name") asset_name = string
              else if (in_asset && depth == asset_depth && pending_key == "url") asset_url = string
              expect_value = 0
              pending_key = ""
            } else {
              pending_key = string
              expect_colon = 1
            }
          } else string = string c
          continue
        }
        if (c == "\"") { in_string = 1; string = ""; continue }
        if (c == " " || c == "\t" || c == "\r" || c == "\n") continue
        if (expect_colon) {
          if (c == ":") { expect_colon = 0; expect_value = 1; continue }
          expect_colon = 0
        }
        if (c == "{" || c == "[") {
          depth++
          if (c == "[" && pending_key == "assets" && in_assets == 0) { in_assets = 1; assets_depth = depth }
          if (c == "{" && in_assets && depth == assets_depth + 1) { in_asset = 1; asset_depth = depth; asset_name = ""; asset_url = "" }
          pending_key = ""
          expect_value = 0
          continue
        }
        if (c == "}" || c == "]") {
          if (in_asset && c == "}" && depth == asset_depth) {
            if (asset_name != "" && asset_url != "") printf "%s %s %s\n", "asset", asset_name, asset_url
            in_asset = 0
            asset_depth = -1
          }
          if (in_assets && c == "]" && depth == assets_depth) in_assets = 0
          depth--
          pending_key = ""
          expect_value = 0
          continue
        }
        if (c == ",") { pending_key = ""; expect_value = 0 }
      }
      gsub(/\r|\n/, " ", message)
      if (tag != "") printf "tag=%s\n", tag
      if (message != "") printf "message=%s\n", message
    }
  ' "$1"
}

release_value() {
  key=$1
  text=$2
  printf '%s\n' "$text" | sed -n "s/^${key}=//p" | head -n 1
}

asset_from_release() {
  name=$1
  text=$2
  printf '%s\n' "$text" | awk -v name="$name" '$1 == "asset" && $2 == name { print $3; exit }'
}

fetch_to() {
  url=$1
  dest=$2
  accept=$3
  if [ -n "$token" ]; then
    curl -fsSL --retry 3 --retry-delay 1 \
      -H "Authorization: Bearer ${token}" \
      -H "Accept: ${accept}" \
      -H "User-Agent: trousse-install" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      -o "$dest" \
      "$url"
  else
    curl -fsSL --retry 3 --retry-delay 1 \
      -H "Accept: ${accept}" \
      -H "User-Agent: trousse-install" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      -o "$dest" \
      "$url"
  fi
}

command -v curl >/dev/null 2>&1 || die "curl is required to download Trousse"
command -v tar >/dev/null 2>&1 || die "tar is required to extract Trousse"
command -v awk >/dev/null 2>&1 || die "awk is required to read the GitHub release"

uname_s=$(uname -s)
case "$uname_s" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) die "unsupported operating system: $uname_s" ;;
esac

uname_m=$(uname -m)
case "$uname_m" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) die "unsupported architecture: $uname_m" ;;
esac

repo=${TROUSSE_REPO:-ethan-br/trousse}
case "$repo" in
  ''|*' '*|*'..'*|*/*/*) die "invalid TROUSSE_REPO: $repo" ;;
esac
case "$repo" in
  */*) ;;
  *) die "TROUSSE_REPO must be owner/name" ;;
esac

version=${TROUSSE_VERSION:-latest}
case "$version" in
  *[!A-Za-z0-9._+-]*) die "invalid TROUSSE_VERSION: $version" ;;
esac
case "$version" in
  latest) ;;
  v*) ;;
  [0-9]*.[0-9]*.[0-9]*) version="v${version}" ;;
esac

if [ -n "${TROUSSE_INSTALL_DIR:-}" ]; then
  install_dir=$TROUSSE_INSTALL_DIR
else
  if [ -z "${HOME:-}" ]; then
    die "HOME is not set; set TROUSSE_INSTALL_DIR"
  fi
  install_dir="$HOME/.local/bin"
fi
case "$install_dir" in
  /) ;;
  */) install_dir=${install_dir%/} ;;
esac

token=${GITHUB_TOKEN:-${GH_TOKEN:-}}
archive_name="trousse-${os}-${arch}.tar.gz"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/trousse-install.XXXXXX")
partial=""
cleanup() {
  if [ -n "${tmp:-}" ]; then rm -rf "$tmp"; fi
  if [ -n "${partial:-}" ]; then rm -f "$partial"; fi
}
trap cleanup EXIT INT TERM

if [ "$version" = "latest" ]; then
  api="https://api.github.com/repos/${repo}/releases/latest"
else
  api="https://api.github.com/repos/${repo}/releases/tags/${version}"
fi

fetch_to "$api" "$tmp/release.json" "application/vnd.github+json"
parsed=$(parse_release "$tmp/release.json") || die "could not parse the GitHub release response"
tag=$(release_value tag "$parsed")
message=$(release_value message "$parsed")
if [ -z "$tag" ]; then
  if [ -n "$message" ]; then
    die "could not resolve a Trousse release: $message"
  fi
  die "could not resolve a Trousse release from $repo"
fi

archive_url=$(asset_from_release "$archive_name" "$parsed")
sums_url=$(asset_from_release "SHA256SUMS.txt" "$parsed")
if [ -z "$archive_url" ] || [ -z "$sums_url" ]; then
  die "release $tag does not contain $archive_name and SHA256SUMS.txt"
fi

printf 'Downloading Trousse %s for %s-%s\n' "$tag" "$os" "$arch"
fetch_to "$archive_url" "$tmp/$archive_name" "application/octet-stream"
fetch_to "$sums_url" "$tmp/SHA256SUMS.txt" "application/octet-stream"

expected=$(awk -v name="$archive_name" '{ sub(/\r$/, "") } $2 == name { print $1; exit }' "$tmp/SHA256SUMS.txt" | tr 'ABCDEF' 'abcdef')
if [ -z "$expected" ]; then
  die "SHA256SUMS.txt has no entry for $archive_name"
fi
actual=$(checksum_of "$tmp/$archive_name" | tr 'ABCDEF' 'abcdef')
if [ "$expected" != "$actual" ]; then
  printf 'error: SHA-256 mismatch for %s\nexpected %s\nactual   %s\n' "$archive_name" "$expected" "$actual" >&2
  exit 1
fi

mkdir -p "$tmp/root"
tar -xzf "$tmp/$archive_name" -C "$tmp/root"
if [ ! -f "$tmp/root/trousse" ]; then
  die "archive did not contain a trousse binary"
fi

mkdir -p "$install_dir"
partial=$(mktemp "$install_dir/.trousse.XXXXXX")
cp "$tmp/root/trousse" "$partial"
chmod 0755 "$partial"
mv -f "$partial" "$install_dir/trousse"
partial=""

printf 'Installed Trousse %s to %s\n' "$tag" "$install_dir/trousse"
case ":${PATH:-}:" in
  *":$install_dir:"*) ;;
  *) printf 'Add Trousse to your PATH:\n  export PATH="%s:$PATH"\n' "$install_dir" ;;
esac
