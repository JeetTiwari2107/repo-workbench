// A deleted index entry and an untracked replacement can share a path.
export function changeId(file) {
  return file ? (file.untracked ? 'new:' : 'tracked:') + file.path : null;
}

export function refreshChecked(checked, requested, status) {
  const latest = new Map([...status.selectedFiles, ...status.files].map(file => [changeId(file), file]));
  return checked.flatMap(file => latest.get(changeId(file)) ?? (requested.has(file.path) ? [] : file));
}
