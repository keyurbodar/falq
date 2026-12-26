import { T, useGT } from "gt-react";
import { FileIcon, FolderIcon, KeyRoundIcon, PaperclipIcon } from "lucide-react";
import type { Ref } from "react";

import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { composerFloatingLayerProps } from "./composerEventScope";

export function ComposerAttachInput({
  ref,
  onPickFiles,
}: {
  readonly ref: Ref<HTMLInputElement>;
  readonly onPickFiles: (files: File[]) => void;
}) {
  return (
    <input
      ref={ref}
      type="file"
      multiple
      className="hidden"
      onChange={(event) => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = "";
        onPickFiles(files);
      }}
    />
  );
}

export function ComposerAttachButton({
  onOpenPicker,
  onPickFolder,
  onAddSecret,
}: {
  readonly onOpenPicker: () => void;
  /** Present when a folder can be attached; the button then opens a menu. */
  readonly onPickFolder?: (() => void) | undefined;
  /** Present when the environment can keep a key out of chat; the button then opens a menu. */
  readonly onAddSecret?: (() => void) | undefined;
}) {
  const gt = useGT();
  // The clip's weight sits in its upper loop; 1px down reads as centered on the row.
  const icon = <PaperclipIcon className="translate-y-px" />;
  if (onPickFolder === undefined && onAddSecret === undefined) {
    return (
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onPointerDown={(event) => event.preventDefault()}
            onClick={onOpenPicker}
            aria-label={gt`Attach files`}
          />
        }
        label={
          <>
            <T>Attach files</T>
          </>
        }
      >
        {icon}
      </SharedTooltipTrigger>
    );
  }
  const label =
    onAddSecret === undefined
      ? gt`Attach files or a folder`
      : onPickFolder === undefined
        ? gt`Attach files or a secret`
        : gt`Attach`;
  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={<Button type="button" variant="ghost" size="icon-sm" aria-label={label} />}
          />
        }
        label={label}
      >
        {icon}
      </SharedTooltipTrigger>
      <MenuPopup align="start" {...composerFloatingLayerProps}>
        <MenuItem onClick={onOpenPicker}>
          <FileIcon />
          <T context="attach menu item, opens a file picker">Files…</T>
        </MenuItem>
        {onPickFolder ? (
          <MenuItem onClick={onPickFolder}>
            <FolderIcon />
            <T context="attach menu item, opens a folder picker">Folder…</T>
          </MenuItem>
        ) : null}
        {onAddSecret ? (
          <MenuItem onClick={onAddSecret}>
            <KeyRoundIcon />
            <T context="attach menu item, opens a dialog to add an API key or password to the message">
              Secret…
            </T>
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
