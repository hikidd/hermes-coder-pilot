#!/usr/bin/env bash
# 仅供本仓手动发布工作流调用；所有输入均由工作流显式传入。
set -euo pipefail
fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ $# == 3 ]] || fail '用法：publish-release.sh <已验证归档绝对路径> <版本> <源码提交 SHA>；仅供 GitHub Actions 调用。'
archive=$1 version=$2 source_sha=$3
release_ref=refs/heads/release
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_EVENT_NAME:-} == workflow_dispatch && ${GITHUB_REF:-} == refs/heads/main && ${GITHUB_REPOSITORY:-} == hikidd/hermes-coder-pilot ]] || fail '拒绝非本仓 main 手动工作流的发布。'
[[ "$archive" == /* && -f "$archive" && -f "$archive.sha256" ]] || fail '需要绝对路径的归档及校验文件。'
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "${archive##*/}" == "coder-pilot-$version.tar.gz" ]] || fail '版本或归档名称无效。'
[[ "$source_sha" =~ ^[0-9a-f]{40}$ && "$source_sha" == "${GITHUB_SHA:-}" ]] || fail '源码提交与工作流不一致。'
root=$(git rev-parse --show-toplevel)
[[ $(git -C "$root" rev-parse HEAD) == "$source_sha" ]] || fail '检出提交与输入不一致。'
[[ $(node -p 'require(process.argv[1]).version' "$root/package.json") == "$version" ]] || fail '版本与源码不一致。'
python3 -I "$root/scripts/verify-package.py" "$archive" --structure-only
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/package"
tar -xzf "$archive" -C "$scratch/package" --strip-components=1
# 归档缺少 .gitignore，补上以忽略导入插件时生成的 __pycache__ 等文件，保持 Hermes 更新所需的干净检出。
printf '__pycache__/\n*.py[cod]\n*.sock\n.env\n.env.*\n' > "$scratch/package/.gitignore"
export GIT_INDEX_FILE="$scratch/index"
git -C "$root" read-tree --empty
git -C "$root" --work-tree="$scratch/package" add -f --all
tree=$(git -C "$root" write-tree)
# ls-remote 必须成功；分支尚未建立时创建首个发行提交。
remote_refs=$(git -C "$root" ls-remote --refs origin "$release_ref" "refs/tags/v$version") || fail '无法读取远端引用。'
[[ "$remote_refs" != *$'\t'"refs/tags/v$version"* ]] || fail '版本标签已存在，拒绝覆盖。'
parent=$(printf '%s\n' "$remote_refs" | awk -v ref="$release_ref" '$2 == ref {print $1}')
parent_args=()
if [[ -n "$parent" ]]; then
  git -C "$root" fetch --no-tags origin "$release_ref"
  [[ $(git -C "$root" rev-parse FETCH_HEAD) == "$parent" ]] || fail 'release 在读取期间发生变化，请重新运行。'
  parent_args=(-p "$parent")
fi
export GIT_AUTHOR_NAME='github-actions[bot]' GIT_AUTHOR_EMAIL='41898282+github-actions[bot]@users.noreply.github.com'
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
commit=$(printf '发布 coder-pilot %s\n\n源码提交: %s\n' "$version" "$source_sha" | git -C "$root" commit-tree "$tree" "${parent_args[@]}")
# 分支和新标签原子更新；非快进或已有标签都会失败。
git -C "$root" push --atomic origin "$commit:$release_ref" "$commit:refs/tags/v$version"
feed="$scratch/feed.yml"
feed_url='https://github.com/hikidd/hermes-coder-pilot/releases/latest/download/feed.yml'
{
  printf 'version: "%s"\n' "$version"
  printf 'released: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'artifacts:\n  git: %s\n' "$commit"
  printf 'notes_url: https://github.com/hikidd/hermes-coder-pilot/releases/tag/v%s\n' "$version"
} > "$feed"
gh release create "v$version" "$archive" "$archive.sha256" "$feed" --repo hikidd/hermes-coder-pilot --verify-tag --title "CoderPilot $version" --notes "源码提交：$source_sha；安装提交：$commit；更新源：$feed_url"
