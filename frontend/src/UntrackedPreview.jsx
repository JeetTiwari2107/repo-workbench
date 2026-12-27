import { useRef } from 'react';

export function UntrackedPreview({ available, requested, result, onPreview, onClose, formatBytes }) {
  const previewButton = useRef(null);
  function close() {
    onClose();
    previewButton.current?.focus();
  }

  return <section className="untracked-preview" aria-label="Untracked file preview">
    <div className="untracked-preview-toolbar">
      <strong>Read-only text preview</strong>
      <button ref={previewButton} className="button subtle" disabled={!available} onClick={onPreview}>
        {result?.data ? 'Reload preview' : result?.error ? 'Retry preview' : 'Preview text'}
      </button>
      {requested && <button className="button subtle" onClick={close}>Close preview</button>}
    </div>
    {!available ? <p className="hint">Refresh Changes to preview this file.</p>
      : !requested ? <p className="hint">UTF-8 text up to 512 KiB</p>
      : !result ? <p className="hint" role="status">Loading file preview…</p>
      : result.error ? <p className="hint" role="status">{result.error}</p>
      : <>
        <p className="hint" role="status">{formatBytes(result.data.bytes)} · UTF-8{result.data.bytes === 0 ? ' · Empty file' : result.data.text.length === 0 ? ' · No text to display' : ''}</p>
        {result.data.text.length > 0 && <pre className="untracked-preview-text" tabIndex={0} aria-label="Untracked file contents">{result.data.text}</pre>}
      </>}
  </section>;
}
