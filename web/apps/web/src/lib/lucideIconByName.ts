import dynamicIconImports from "lucide-react/dynamicIconImports";
import type { LucideIcon, LucideProps } from "lucide-react";
import { createElement, useEffect, useState } from "react";

type DynamicIconName = keyof typeof dynamicIconImports;

const iconLoaders = dynamicIconImports as Record<string, () => Promise<{ default: LucideIcon }>>;
const loadedIcons = new Map<string, LucideIcon>();
const pendingIcons = new Map<string, Promise<LucideIcon | undefined>>();
const wrapperComponents = new Map<string, LucideIcon>();

function toKebabName(name: string): string {
  return (name.match(/[A-Z][a-z]*|[0-9]+[a-z]*|[a-z]+/g) ?? []).join("-").toLowerCase();
}

function resolveIconKey(name: string): DynamicIconName | undefined {
  if (Object.hasOwn(iconLoaders, name)) return name as DynamicIconName;
  const lower = name.toLowerCase();
  if (Object.hasOwn(iconLoaders, lower)) return lower as DynamicIconName;
  const kebab = toKebabName(name);
  if (Object.hasOwn(iconLoaders, kebab)) return kebab as DynamicIconName;
  return undefined;
}

export const lucideIconNames: ReadonlyArray<string> = Object.keys(dynamicIconImports);

export function loadLucideIcon(name: string): Promise<LucideIcon | undefined> {
  const key = resolveIconKey(name);
  if (!key) return Promise.resolve(undefined);
  const cached = loadedIcons.get(key);
  if (cached) return Promise.resolve(cached);
  let pending = pendingIcons.get(key);
  if (!pending) {
    const loader = iconLoaders[key]!;
    pending = loader()
      .then((module) => {
        loadedIcons.set(key, module.default);
        return module.default;
      })
      .catch(() => {
        pendingIcons.delete(key);
        return undefined;
      });
    pendingIcons.set(key, pending);
  }
  return pending;
}

export function lucideIconByName(name: string): LucideIcon | undefined {
  const key = resolveIconKey(name);
  if (!key) return undefined;
  const loaded = loadedIcons.get(key);
  if (loaded) return loaded;
  let wrapper = wrapperComponents.get(key);
  if (!wrapper) {
    const DynamicLucideIcon = function DynamicLucideIcon(props: LucideProps) {
      const [Icon, setIcon] = useState<LucideIcon | null>(() => loadedIcons.get(key) ?? null);
      useEffect(() => {
        if (Icon !== null) return;
        let active = true;
        void loadLucideIcon(key).then((resolved) => {
          if (active && resolved) setIcon(() => resolved);
        });
        return () => {
          active = false;
        };
      }, [Icon]);
      return Icon ? createElement(Icon, props) : null;
    };
    wrapper = DynamicLucideIcon as unknown as LucideIcon;
    wrapperComponents.set(key, wrapper);
  }
  return wrapper;
}
