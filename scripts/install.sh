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

parse_release_jq() {
  jq -r '
    (if (.tag_name|type) == "string" and .tag_name != "" then "tag=" + .tag_name else empty end),
    (if (.message|type) == "string" and .message != "" then "message=" + .message else empty end),
    ((.assets // [])[] | select((.name|type) == "string" and (.url|type) == "string" and .name != "" and .url != "") | "asset " + .name + " " + .url)
  ' "$1"
}

parse_release_python() {
  python3 -c '
import json, sys
doc = json.load(open(sys.argv[1], encoding="utf-8"))
tag = doc.get("tag_name") if isinstance(doc, dict) else ""
message = doc.get("message") if isinstance(doc, dict) else ""
if isinstance(tag, str) and tag:
    print("tag=" + tag.replace("\n", " ").replace("\r", " "))
if isinstance(message, str) and message:
    print("message=" + message.replace("\n", " ").replace("\r", " "))
for asset in (doc.get("assets") if isinstance(doc, dict) else None) or []:
    if not isinstance(asset, dict):
        continue
    name, url = asset.get("name"), asset.get("url")
    if isinstance(name, str) and isinstance(url, str) and name and url and " " not in name and " " not in url and "\n" not in name and "\n" not in url:
        print("asset " + name + " " + url)
' "$1"
}

parse_release_node() {
  node -e '
const fs = require("fs");
const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const tag = doc && typeof doc.tag_name === "string" ? doc.tag_name : "";
const message = doc && typeof doc.message === "string" ? doc.message : "";
if (tag) process.stdout.write("tag=" + tag.replace(/[\r\n]/g, " ") + "\n");
if (message) process.stdout.write("message=" + message.replace(/[\r\n]/g, " ") + "\n");
for (const asset of (doc && doc.assets) || []) {
  if (!asset || typeof asset.name !== "string" || typeof asset.url !== "string") continue;
  if (!asset.name || !asset.url || /[\s]/.test(asset.name) || /[\s]/.test(asset.url)) continue;
  process.stdout.write("asset " + asset.name + " " + asset.url + "\n");
}
' "$1"
}

parse_release_bun() {
  bun -e '
const fs = require("fs");
const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const tag = doc && typeof doc.tag_name === "string" ? doc.tag_name : "";
const message = doc && typeof doc.message === "string" ? doc.message : "";
if (tag) process.stdout.write("tag=" + tag.replace(/[\r\n]/g, " ") + "\n");
if (message) process.stdout.write("message=" + message.replace(/[\r\n]/g, " ") + "\n");
for (const asset of (doc && doc.assets) || []) {
  if (!asset || typeof asset.name !== "string" || typeof asset.url !== "string") continue;
  if (!asset.name || !asset.url || /[\s]/.test(asset.name) || /[\s]/.test(asset.url)) continue;
  process.stdout.write("asset " + asset.name + " " + asset.url + "\n");
}
' "$1"
}

parse_release_perl() {
  perl -MJSON::PP -e '
my $path = $ARGV[0];
open my $fh, "<:raw", $path or die $!;
local $/;
my $doc = decode_json(<$fh>);
my $tag = ref($doc) eq "HASH" && defined $doc->{tag_name} ? $doc->{tag_name} : "";
my $message = ref($doc) eq "HASH" && defined $doc->{message} ? $doc->{message} : "";
$tag =~ s/[\r\n]/ /g if defined $tag;
$message =~ s/[\r\n]/ /g if defined $message;
print "tag=$tag\n" if defined $tag && $tag ne "" && !ref($tag);
print "message=$message\n" if defined $message && $message ne "" && !ref($message);
my $assets = ref($doc) eq "HASH" ? $doc->{assets} : undef;
for my $asset (ref($assets) eq "ARRAY" ? @$assets : ()) {
  next unless ref($asset) eq "HASH";
  my ($name, $url) = ($asset->{name}, $asset->{url});
  next unless defined $name && defined $url && !ref($name) && !ref($url) && $name ne "" && $url ne "" && $name !~ /\s/ && $url !~ /\s/;
  print "asset $name $url\n";
}
' "$1"
}

parse_release_awk() {
  awk '
    function hexval(h,    i, c, v, d) {
      v = 0
      for (i = 1; i <= length(h); i++) {
        c = substr(h, i, 1)
        if (c >= "0" && c <= "9") d = c + 0
        else if (c >= "a" && c <= "f") d = index("abcdef", c) + 9
        else if (c >= "A" && c <= "F") d = index("ABCDEF", c) + 9
        else return -1
        v = v * 16 + d
      }
      return v
    }
    function utf8(cp,    b1, b2, b3) {
      if (cp < 0) return ""
      if (cp < 128) return sprintf("%c", cp)
      if (cp < 2048) return sprintf("%c%c", 192 + int(cp / 64), 128 + (cp % 64))
      b1 = 224 + int(cp / 4096)
      b2 = 128 + (int(cp / 64) % 64)
      b3 = 128 + (cp % 64)
      return sprintf("%c%c%c", b1, b2, b3)
    }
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
            else if (c == "b") string = string "\b"
            else if (c == "f") string = string "\f"
            else if (c == "u") {
              hex = substr(data, i + 1, 4)
              if (hex ~ /^[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]$/) {
                string = string utf8(hexval(hex))
                i += 4
              } else string = string c
            } else string = string c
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

parse_release() {
  json_path=$1
  if command -v jq >/dev/null 2>&1; then
    parse_release_jq "$json_path"
  elif command -v python3 >/dev/null 2>&1; then
    parse_release_python "$json_path"
  elif command -v node >/dev/null 2>&1; then
    parse_release_node "$json_path"
  elif command -v bun >/dev/null 2>&1; then
    parse_release_bun "$json_path"
  elif command -v perl >/dev/null 2>&1; then
    parse_release_perl "$json_path"
  else
    parse_release_awk "$json_path"
  fi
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
dest="$install_dir/trousse"
if [ -d "$dest" ]; then
  die "install destination is a directory: $dest"
fi
partial=$(mktemp "$install_dir/.trousse.XXXXXX")
cp "$tmp/root/trousse" "$partial"
chmod 0755 "$partial"
if [ -d "$dest" ]; then
  die "install destination is a directory: $dest"
fi
mv -f "$partial" "$dest"
partial=""

printf 'Installed Trousse %s to %s\n' "$tag" "$install_dir/trousse"
case ":${PATH:-}:" in
  *":$install_dir:"*) ;;
  *) printf 'Add Trousse to your PATH:\n  export PATH="%s:$PATH"\n' "$install_dir" ;;
esac
