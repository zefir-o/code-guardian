#!/usr/bin/env bash
set -u

result_path="${1:?monitor result path is required}"
service_pid="${2:?service process id is required}"
samples_path="${3:-}"
max_git=0
max_managed_git=0
max_trivy=0
max_managed_trivy=0
max_service_rss=0
max_git_rss=0
max_trivy_rss=0
max_trivy_hwm=0
max_current=0
max_anon=0
max_file=0
first=true

read_rss() {
  local pid="$1" key value unit
  rss_bytes=0
  hwm_bytes=0
  [[ -r "/proc/$pid/status" ]] || return
  while read -r key value unit; do
    if [[ "$key" == "VmRSS:" ]]; then
      rss_bytes=$((value * 1024))
    elif [[ "$key" == "VmHWM:" ]]; then
      hwm_bytes=$((value * 1024))
    fi
  done <"/proc/$pid/status" 2>/dev/null
}

while true; do
  git_count=0
  managed_git_count=0
  trivy_count=0
  managed_trivy_count=0
  git_rss=0
  trivy_rss=0
  trivy_hwm=0
  read_rss "$service_pid"
  service_rss=$rss_bytes
  for comm_path in /proc/[0-9]*/comm; do
    [[ -r "$comm_path" ]] || continue
    IFS= read -r command <"$comm_path" || continue
    [[ "$command" == "git" || "$command" == "trivy" ]] || continue
    process_dir="${comm_path%/comm}"
    IFS= read -r stat_contents <"$process_dir/stat" || continue
    stat_fields="${stat_contents##*) }"
    stat_fields="${stat_fields#* }"
    parent_pid="${stat_fields%% *}"
    read_rss "${process_dir##*/}"
    if [[ "$command" == "git" ]]; then
      ((git_count += 1))
      ((git_rss += rss_bytes))
      [[ "$parent_pid" == "$service_pid" ]] && ((managed_git_count += 1))
    else
      ((trivy_count += 1))
      ((trivy_rss += rss_bytes))
      ((trivy_hwm += hwm_bytes))
      [[ "$parent_pid" == "$service_pid" ]] && ((managed_trivy_count += 1))
    fi
  done
  current=0
  anon=0
  file=0
  [[ -r /sys/fs/cgroup/memory.current ]] && current="$(</sys/fs/cgroup/memory.current)"
  [[ -r /sys/fs/cgroup/memory.usage_in_bytes ]] && current="$(</sys/fs/cgroup/memory.usage_in_bytes)"
  while read -r key value; do
    case "$key" in
      anon) anon=$value ;;
      file) file=$value ;;
    esac
  done </sys/fs/cgroup/memory.stat
  if [[ -n "$samples_path" ]]; then
    printf '{"time":%s,"current":%s,"anon":%s,"file":%s,"serviceRss":%s,"gitRss":%s,"trivyRss":%s,"gitCount":%s,"trivyCount":%s}\n' \
      "$(date +%s%3N)" "$current" "$anon" "$file" "$service_rss" "$git_rss" "$trivy_rss" "$git_count" "$trivy_count" >>"$samples_path"
  fi
  if [[ "$first" == "true" ]] || (( git_count > max_git || managed_git_count > max_managed_git || trivy_count > max_trivy || managed_trivy_count > max_managed_trivy || service_rss > max_service_rss || git_rss > max_git_rss || trivy_rss > max_trivy_rss || trivy_hwm > max_trivy_hwm || current > max_current || anon > max_anon || file > max_file )); then
    first=false
    (( git_count > max_git )) && max_git=$git_count
    (( managed_git_count > max_managed_git )) && max_managed_git=$managed_git_count
    (( trivy_count > max_trivy )) && max_trivy=$trivy_count
    (( managed_trivy_count > max_managed_trivy )) && max_managed_trivy=$managed_trivy_count
    (( service_rss > max_service_rss )) && max_service_rss=$service_rss
    (( git_rss > max_git_rss )) && max_git_rss=$git_rss
    (( trivy_rss > max_trivy_rss )) && max_trivy_rss=$trivy_rss
    (( trivy_hwm > max_trivy_hwm )) && max_trivy_hwm=$trivy_hwm
    (( current > max_current )) && max_current=$current
    (( anon > max_anon )) && max_anon=$anon
    (( file > max_file )) && max_file=$file
    printf '{"maxObservedGitProcesses":%s,"maxObservedManagedGitProcesses":%s,"maxObservedTrivyProcesses":%s,"maxObservedManagedTrivyProcesses":%s,"maxServiceRssBytes":%s,"maxGitRssBytes":%s,"maxTrivyRssBytes":%s,"maxTrivyPeakRssBytes":%s,"maxCgroupCurrentBytes":%s,"maxCgroupAnonymousBytes":%s,"maxCgroupFileCacheBytes":%s}\n' \
      "$max_git" "$max_managed_git" "$max_trivy" "$max_managed_trivy" "$max_service_rss" "$max_git_rss" "$max_trivy_rss" "$max_trivy_hwm" "$max_current" "$max_anon" "$max_file" >"$result_path.tmp"
    mv "$result_path.tmp" "$result_path"
  fi
  sleep 0.1
done
