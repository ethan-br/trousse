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

release_tag() {
  sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -n 1
}

release_message() {
  sed -n 's/.*"message"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -n 1
}

asset_url() {
  filename=$1
  json_path=$2
  awk -v filename="$filename" '
    {
      data = data $0 "\n"
    }
    END {
      needle = "\"name\": \"" filename "\""
      pos = index(data, needle)
      if (pos == 0) {
        needle = "\"name\":\"" filename "\""
        pos = index(data, needle)
      }
      if (pos == 0) exit 2
      head = substr(data, 1, pos)
      asset = ""
      rest = head
      while (match(rest, /https:\/\/api\.github\.com\/repos\/[^"]*\/releases\/assets\/[0-9]+/)) {
        asset = substr(rest, RSTART, RLENGTH)
        rest = substr(rest, RSTART + RLENGTH)
      }
      if (asset == "") exit 3
      printf "%s\n", asset
    }
  ' "$json_path"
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
  *[!A-Za-z0-9._-]*) die "invalid TROUSSE_VERSION: $version" ;;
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
partial="$install_dir/.trousse-install-$$"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/trousse-install.XXXXXX")
trap 'rm -rf "$tmp"; rm -f "$partial"' EXIT INT TERM

if [ "$version" = "latest" ]; then
  api="https://api.github.com/repos/${repo}/releases/latest"
else
  api="https://api.github.com/repos/${repo}/releases/tags/${version}"
fi

fetch_to "$api" "$tmp/release.json" "application/vnd.github+json"
tag=$(release_tag "$tmp/release.json" || true)
if [ -z "$tag" ]; then
  message=$(release_message "$tmp/release.json" || true)
  if [ -n "$message" ]; then
    die "could not resolve a Trousse release: $message"
  fi
  die "could not resolve a Trousse release from $repo"
fi

archive_url=$(asset_url "$archive_name" "$tmp/release.json" || true)
sums_url=$(asset_url "SHA256SUMS.txt" "$tmp/release.json" || true)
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
cp "$tmp/root/trousse" "$partial"
chmod 0755 "$partial"
mv -f "$partial" "$install_dir/trousse"

printf 'Installed Trousse %s to %s\n' "$tag" "$install_dir/trousse"
case ":${PATH:-}:" in
  *":$install_dir:"*) ;;
  *) printf 'Add Trousse to your PATH:\n  export PATH="%s:$PATH"\n' "$install_dir" ;;
esac
