import React, { useMemo } from "react";
import { ChevronRight, FileDiff, Folder } from "../../components/Icons.tsx";

export interface DiffTreeFile {
  path: string;
  added?: number;
  removed?: number;
}

interface Directory {
  directories: Map<string, Directory>;
  files: Array<DiffTreeFile & { name: string }>;
}

function createDirectory(): Directory {
  return { directories: new Map(), files: [] };
}

function buildTree(files: DiffTreeFile[]) {
  const root = createDirectory();
  for (const file of files) {
    const parts = file.path.split("/");
    const name = parts.pop() ?? file.path;
    let directory = root;
    for (const part of parts) {
      let child = directory.directories.get(part);
      if (!child) {
        child = createDirectory();
        directory.directories.set(part, child);
      }
      directory = child;
    }
    directory.files.push({ ...file, name });
  }
  return root;
}

function Branch({ directory, selected, onSelect }: {
  directory: Directory;
  selected: string;
  onSelect: (path: string) => void;
}) {
  return <ul className="crane-diff-tree-branch">
    {Array.from(directory.directories, ([name, child]) => (
      <li key={`dir:${name}`}>
        <details open>
          <summary className="crane-diff-tree-row" title={name}>
            <ChevronRight className="crane-diff-tree-chevron" aria-hidden />
            <Folder aria-hidden />
            <span className="truncate">{name}</span>
          </summary>
          <Branch directory={child} selected={selected} onSelect={onSelect} />
        </details>
      </li>
    ))}
    {directory.files.map((file) => (
      <li key={`file:${file.name}`}>
        <button type="button" className="crane-diff-tree-row" aria-label={file.path} title={file.path}
          aria-current={file.path === selected ? "true" : undefined} onClick={() => onSelect(file.path)}>
          <FileDiff aria-hidden />
          <span className="min-w-0 flex-1 truncate">{file.name}</span>
          {Boolean(file.added || file.removed) && <span className="crane-diffstat" aria-hidden>
            {Boolean(file.added) && <span data-kind="add">+{file.added}</span>}
            {Boolean(file.removed) && <span data-kind="del">−{file.removed}</span>}
          </span>}
        </button>
      </li>
    ))}
  </ul>;
}

export function DiffFileTree({ files, selected, onSelect }: {
  files: DiffTreeFile[];
  selected: string;
  onSelect: (path: string) => void;
}) {
  const tree = useMemo(() => buildTree(files), [files]);
  return <section aria-label="变更文件" className="crane-diff-tree">
    <Branch directory={tree} selected={selected} onSelect={onSelect} />
  </section>;
}
