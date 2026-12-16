#!/usr/bin/env bash
# 仅供本仓手动发布工作流调用；所有输入均由工作流显式传入。
set -euo pipefail
fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ $# == 3 ]] || fail '用法：publish-release.sh <已验证归档绝对路径> <版本> <源码提交 SHA>；仅供 GitHub Actions 调用。'
archive=$1 version=$2 source_sha=$3
main_ref=refs/heads/main
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_EVENT_NAME:-} == workflow_dispatch && ${GITHUB_REF:-} == "$main_ref" && ${GITHUB_REPOSITORY:-} == hikidd/hermes-coder-pilot ]] || fail '拒绝非本仓 main 手动工作流的发布。'
[[ "$archive" == /* && -f "$archive" && -f "$archive.sha256" ]] || fail '需要绝对路径的归档及校验文件。'
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "${archive##*/}" == "coder-pilot-$version.tar.gz" ]] || fail '版本或归档名称无效。'
[[ "$source_sha" =~ ^[0-9a-f]{40}$ && "$source_sha" == "${GITHUB_SHA:-}" ]] || fail '源码提交与工作流不一致。'
root=$(git rev-parse --show-toplevel)
[[ $(git -C "$root" rev-parse HEAD) == "$source_sha" ]] || fail '检出提交与输入不一致。'
[[ -z $(git -C "$root" status --porcelain) ]] || fail '发布需要干净的 main 检出。'
[[ $(node -p 'require(process.argv[1]).version' "$root/package.json") == "$version" ]] || fail '版本与源码不一致。'
python3 -I "$root/scripts/verify-package.py" "$archive" --structure-only

tag="v$version"
tag_ref="refs/tags/$tag"
remote_refs=$(git -C "$root" ls-remote --refs origin "$main_ref" "$tag_ref") || fail '无法读取远端引用。'
[[ "$remote_refs" != *$'\t'"$tag_ref"* ]] || fail '版本标签已存在，拒绝覆盖。'
remote_main=$(printf '%s\n' "$remote_refs" | awk -v ref="$main_ref" '$2 == ref {print $1}')
[[ "$remote_main" == "$source_sha" ]] || fail '远端 main 已变化，请在最新提交重新运行。'

# 直接使用 build job 构建并验证的产物，避免在有写权限的 job 中重建或替换其他文件。
outputs=(desktop/plugin.js lib/host.mjs lib/build-info.json lib/tool-definitions.json)
members=()
for file in "${outputs[@]}"; do
  members+=("coder-pilot/$file")
done
tar -xzf "$archive" -C "$root" --strip-components=1 --no-same-owner --no-same-permissions -- "${members[@]}"
git -C "$root" add -- "${outputs[@]}"
export GIT_AUTHOR_NAME='github-actions[bot]' GIT_AUTHOR_EMAIL='41898282+github-actions[bot]@users.noreply.github.com'
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
# 产物相同时也创建明确的发行提交，标签指向同一棵安装树。
git -C "$root" commit --allow-empty -m "发布 coder-pilot $version" -m "源码提交: $source_sha"
commit=$(git -C "$root" rev-parse HEAD)
git -C "$root" tag "$tag" "$commit"
# 只原子更新 main 和本次新标签；非快进或已有标签都会失败。
git -C "$root" push --atomic --no-follow-tags origin "$commit:$main_ref" "$tag_ref:$tag_ref"
gh release create "$tag" "$archive" "$archive.sha256" --repo hikidd/hermes-coder-pilot --verify-tag --title "CoderPilot $version" --notes "源码提交：$source_sha；安装提交：$commit"
