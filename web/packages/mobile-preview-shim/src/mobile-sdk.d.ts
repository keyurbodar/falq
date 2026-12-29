import type { ComponentType, ReactElement, ReactNode } from "react";

/** Primitive JSON values safe to cross RPC, KV, and on-device DB boundaries. */
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/** Unsubscribes a listener, screen, mode, or overlay registration. */
export type Disposer = () => void;

// ---- NitroUI Layout & Surface Primitives ----

export type Dimension = number | `${number}%` | "auto";
export type FlexDirection = "row" | "column" | "row-reverse" | "column-reverse";
export type FlexAlign = "flex-start" | "flex-end" | "center" | "stretch" | "baseline";
export type FlexJustify =
  | "flex-start"
  | "flex-end"
  | "center"
  | "space-between"
  | "space-around"
  | "space-evenly";
export type OverflowMode = "visible" | "hidden" | "scroll";

export interface SafeAreaInsets {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

export interface LayoutStyle {
  readonly flex?: number;
  readonly flexGrow?: number;
  readonly flexShrink?: number;
  readonly flexDirection?: FlexDirection;
  readonly flexWrap?: "nowrap" | "wrap";
  readonly alignItems?: FlexAlign;
  readonly alignSelf?: FlexAlign | "auto";
  readonly justifyContent?: FlexJustify;
  readonly gap?: number;
  readonly rowGap?: number;
  readonly columnGap?: number;
  readonly width?: Dimension;
  readonly height?: Dimension;
  readonly minWidth?: number;
  readonly minHeight?: number;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly padding?: number;
  readonly paddingHorizontal?: number;
  readonly paddingVertical?: number;
  readonly paddingTop?: number;
  readonly paddingBottom?: number;
  readonly paddingLeft?: number;
  readonly paddingRight?: number;
  readonly margin?: number;
  readonly marginHorizontal?: number;
  readonly marginVertical?: number;
  readonly marginTop?: number;
  readonly marginBottom?: number;
  readonly marginLeft?: number;
  readonly marginRight?: number;
  readonly borderWidth?: number;
  readonly overflow?: OverflowMode;
  readonly position?: "relative" | "absolute";
  readonly top?: number;
  readonly bottom?: number;
  readonly left?: number;
  readonly right?: number;
}

export interface SurfaceStyle {
  readonly background?: string;
  readonly borderColor?: string;
  readonly cornerRadius?: number;
  readonly opacity?: number;
  readonly shadowColor?: string;
  readonly shadowRadius?: number;
  readonly blurRadius?: number;
}

// ---- Theme Tokens ----

export type ThemeAppearance = "light" | "dark";

export interface ThemeColors {
  readonly screen: string;
  readonly surface: string;
  readonly surfaceElevated: string;
  readonly glassFallback: string;
  readonly border: string;
  readonly foreground: string;
  readonly muted: string;
  readonly primary: string;
  readonly primaryForeground: string;
  readonly primaryText: string;
  readonly secondaryButton: string;
  readonly secondaryButtonForeground: string;
  readonly subtleStrong: string;
  readonly accent: string;
  readonly success: string;
  readonly warning: string;
  readonly danger: string;
  readonly dangerBackground: string;
}

export interface ThemeSpacing {
  readonly xs: number;
  readonly sm: number;
  readonly md: number;
  readonly lg: number;
  readonly xl: number;
}

export interface ThemeRadii {
  readonly sm: number;
  readonly md: number;
  readonly lg: number;
  readonly pill: number;
}

export interface ThemeTypography {
  readonly fontFamily: string;
  readonly monoFamily: string;
  readonly caption: number;
  readonly body: number;
  readonly subhead: number;
  readonly title: number;
  readonly display: number;
}

export interface Theme extends ThemeColors {
  readonly id: string;
  readonly appearance: ThemeAppearance;
  readonly spacing: ThemeSpacing;
  readonly radii: ThemeRadii;
  readonly typography: ThemeTypography;
  readonly safeArea: SafeAreaInsets;
}

// ---- NitroUI Component Props ----

export interface NitroBaseProps {
  readonly testID?: string;
  readonly accessibilityLabel?: string;
  readonly layout?: LayoutStyle;
  readonly style?: SurfaceStyle;
}

export interface ViewProps extends NitroBaseProps {
  readonly onPress?: () => void;
  readonly interactive?: boolean;
  readonly children?: ReactNode;
}

export interface LabelProps extends NitroBaseProps {
  readonly fontSize?: number;
  readonly fontWeight?: "regular" | "medium" | "semibold" | "bold" | "400" | "500" | "600" | "700";
  readonly color?: string;
  readonly textAlign?: "left" | "center" | "right";
  readonly numberOfLines?: number;
  readonly monospace?: boolean;
  readonly children?: ReactNode;
}

export interface ScrollViewProps extends NitroBaseProps {
  readonly horizontal?: boolean;
  readonly showsScrollIndicator?: boolean;
  readonly contentContainerLayout?: LayoutStyle;
  readonly children?: ReactNode;
}

export interface ImageViewProps extends NitroBaseProps {
  readonly source: string;
  readonly alt?: string;
  readonly contentFit?: "cover" | "contain" | "fill";
  readonly width?: number;
  readonly height?: number;
}

export interface GlassViewProps extends NitroBaseProps {
  readonly cornerRadius?: number;
  readonly interactive?: boolean;
  readonly intensity?: number;
  readonly onPress?: () => void;
  readonly children?: ReactNode;
}

export type ButtonTone = "primary" | "secondary" | "danger" | "text" | "contrast";

export interface ButtonProps extends NitroBaseProps {
  readonly label: string;
  readonly onPress: () => void;
  readonly tone?: ButtonTone;
  readonly icon?: string;
  readonly disabled?: boolean;
  readonly fullWidth?: boolean;
  readonly compact?: boolean;
}

export interface TextFieldProps extends NitroBaseProps {
  readonly value: string;
  readonly onChangeText: (text: string) => void;
  readonly placeholder?: string;
  readonly multiline?: boolean;
  readonly secureTextEntry?: boolean;
  readonly disabled?: boolean;
  readonly onSubmitEditing?: () => void;
}

export interface ModalSheetProps extends NitroBaseProps {
  readonly visible: boolean;
  readonly title?: string;
  readonly onClose: () => void;
  readonly detents?: readonly ("medium" | "large")[];
  readonly children?: ReactNode;
}

export declare function View(props: ViewProps): ReactElement;
export declare function Label(props: LabelProps): ReactElement;
export declare function ScrollView(props: ScrollViewProps): ReactElement;
export declare function ImageView(props: ImageViewProps): ReactElement;
export declare function GlassView(props: GlassViewProps): ReactElement;
export declare function Button(props: ButtonProps): ReactElement;
export declare function TextField(props: TextFieldProps): ReactElement;
export declare function ModalSheet(props: ModalSheetProps): ReactElement;

// ---- sdk.core.* ----

export interface CoreThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly status: "idle" | "running" | "error";
  readonly model: string;
  readonly updatedAtMs: number;
}

export interface CoreMessage {
  readonly id: string;
  readonly threadId: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly createdAtMs: number;
}

export interface CoreRpcOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface CoreKvStore {
  readonly get: <T extends JsonValue = JsonValue>(key: string) => Promise<T | null>;
  readonly set: (key: string, value: JsonValue) => Promise<void>;
  readonly delete: (key: string) => Promise<void>;
  readonly list: (prefix?: string) => Promise<readonly { readonly key: string; readonly value: JsonValue }[]>;
}

export interface CoreVoiceApi {
  readonly transcribe: (audioBase64: string, options?: { readonly language?: string; readonly model?: string }) => Promise<{ readonly text: string; readonly language: string; readonly durationMs: number }>;
  readonly speak: (text: string, options?: { readonly voice?: string; readonly format?: "mp3" | "opus" | "wav" }) => Promise<ArrayBuffer>;
}

export interface CoreEventsApi {
  readonly subscribe: <T = JsonValue>(topic: string, listener: (payload: T) => void) => Disposer;
  readonly emit: (topic: string, payload?: JsonValue) => void;
}

export interface CoreNavigationApi {
  readonly push: (route: string, params?: Readonly<Record<string, string>>) => void;
  readonly pop: () => void;
  readonly switchMode: (modeId: string) => void;
}

export interface MobileSdkCore {
  readonly apiVersion: string;
  readonly extensionId: string;
  readonly rpc: <T = JsonValue>(method: string, params?: JsonValue, options?: CoreRpcOptions) => Promise<T>;
  readonly sendPrompt: (threadId: string, prompt: string, options?: { readonly model?: string }) => Promise<{ readonly turnId: string }>;
  readonly listThreads: (limit?: number) => Promise<readonly CoreThreadSummary[]>;
  readonly getMessages: (threadId: string, limit?: number) => Promise<readonly CoreMessage[]>;
  readonly kv: CoreKvStore;
  readonly voice: CoreVoiceApi;
  readonly events: CoreEventsApi;
  readonly nav: CoreNavigationApi;
}

// ---- sdk.os.* ----

export interface ScreenNode {
  readonly id: string;
  readonly className: string;
  readonly text?: string;
  readonly contentDescription?: string;
  readonly clickable: boolean;
  readonly editable: boolean;
  readonly bounds: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
  readonly children?: readonly ScreenNode[];
}

export interface ScreenSnapshot {
  readonly packageName: string;
  readonly activityName: string;
  readonly timestampMs: number;
  readonly widthDp: number;
  readonly heightDp: number;
  readonly nodes: readonly ScreenNode[];
  readonly screenshotBase64?: string;
}

export type PhoneAction =
  | { readonly kind: "tap"; readonly x: number; readonly y: number }
  | { readonly kind: "tap_node"; readonly nodeId: string }
  | { readonly kind: "type"; readonly text: string; readonly nodeId?: string }
  | { readonly kind: "swipe"; readonly fromX: number; readonly fromY: number; readonly toX: number; readonly toY: number; readonly durationMs?: number }
  | { readonly kind: "back" }
  | { readonly kind: "home" }
  | { readonly kind: "open_app"; readonly packageName: string };

export interface PhoneActionResult {
  readonly ok: boolean;
  readonly error?: string;
}

export type PhoneDataKind =
  | "notifications"
  | "contacts"
  | "calendar"
  | "sms"
  | "clipboard"
  | "battery"
  | "location";

export interface PhoneDataQuery {
  readonly kind: PhoneDataKind;
  readonly query?: string;
  readonly limit?: number;
}

export interface OverlayConfig {
  readonly id: string;
  readonly visible: boolean;
  readonly anchor?: "top" | "bottom" | "floating";
  readonly payload?: JsonValue;
}

export interface ShortcutConfig {
  readonly id: string;
  readonly shortLabel: string;
  readonly longLabel?: string;
  readonly route: string;
  readonly icon?: string;
}

export type PermissionKind =
  | "accessibility"
  | "overlay"
  | "notifications"
  | "microphone"
  | "contacts"
  | "calendar"
  | "sms"
  | "location";

export type PermissionStatus = "granted" | "denied" | "prompt";
export type HapticStyle = "light" | "medium" | "heavy" | "success" | "warning" | "error";

export interface MobileSdkOs {
  readonly captureScreen: (options?: { readonly includeScreenshot?: boolean }) => Promise<ScreenSnapshot>;
  readonly performAction: (action: PhoneAction) => Promise<PhoneActionResult>;
  readonly queryData: <T = JsonValue>(query: PhoneDataQuery) => Promise<T>;
  readonly setOverlay: (config: OverlayConfig) => Promise<{ readonly ok: boolean }>;
  readonly pinShortcut: (config: ShortcutConfig) => Promise<{ readonly ok: boolean }>;
  readonly checkPermission: (permission: PermissionKind) => Promise<PermissionStatus>;
  readonly requestPermission: (permission: PermissionKind) => Promise<PermissionStatus>;
  readonly haptic: (style: HapticStyle) => void;
  readonly shareText: (text: string, title?: string) => Promise<void>;
}

// ---- sdk.db.* ----

export type DbRow = Readonly<Record<string, JsonPrimitive>>;

export interface DbQueryResult<Row extends DbRow = DbRow> {
  readonly rows: readonly Row[];
  readonly durationMs: number;
}

export interface DbExecResult {
  readonly changes: number;
  readonly lastInsertRowId: number;
}

export interface DbTransaction {
  readonly query: <Row extends DbRow = DbRow>(sql: string, params?: readonly JsonPrimitive[]) => Promise<DbQueryResult<Row>>;
  readonly execute: (sql: string, params?: readonly JsonPrimitive[]) => Promise<DbExecResult>;
}

export interface DbKvEntry {
  readonly key: string;
  readonly value: JsonValue;
  readonly updatedAtMs: number;
}

export interface MobileSdkDb {
  readonly query: <Row extends DbRow = DbRow>(sql: string, params?: readonly JsonPrimitive[]) => Promise<DbQueryResult<Row>>;
  readonly execute: (sql: string, params?: readonly JsonPrimitive[]) => Promise<DbExecResult>;
  readonly transaction: <T>(fn: (tx: DbTransaction) => Promise<T>) => Promise<T>;
  readonly kvGet: <T extends JsonValue = JsonValue>(key: string) => Promise<T | null>;
  readonly kvSet: (key: string, value: JsonValue) => Promise<void>;
  readonly kvDelete: (key: string) => Promise<void>;
  readonly kvList: (prefix?: string) => Promise<readonly DbKvEntry[]>;
  readonly syncNow: () => Promise<{ readonly syncedAtMs: number }>;
}

// ---- Plugin Definition ----

export interface MobileScreenProps {
  readonly route: string;
  readonly params: Readonly<Record<string, string>>;
  readonly sdk: MobilePluginSdk;
  readonly theme: Theme;
}

export interface MobileModeRegistration {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly chrome?: "app" | "full";
  readonly rootScreen: ComponentType<MobileScreenProps>;
}

export interface MobileOverlayRegistration {
  readonly id: string;
  readonly title: string;
  readonly component: ComponentType<{ readonly sdk: MobilePluginSdk; readonly theme: Theme; readonly dismiss: () => void }>;
}

export interface MobilePluginInfo {
  readonly id: string;
  readonly version: string;
  readonly surface: "mobile";
}

export interface MobilePluginSdk {
  readonly info: MobilePluginInfo;
  readonly theme: Theme;
  readonly core: MobileSdkCore;
  readonly os: MobileSdkOs;
  readonly db: MobileSdkDb;
  readonly registerMode: (mode: MobileModeRegistration) => Disposer;
  readonly registerScreen: (route: string, component: ComponentType<MobileScreenProps>) => Disposer;
  readonly registerOverlay: (overlay: MobileOverlayRegistration) => Disposer;
}

export type MobilePluginSetup = (sdk: MobilePluginSdk) => void | Disposer | Promise<void | Disposer>;

export interface MobilePluginDefinition {
  readonly kind: "falq-mobile-plugin";
  readonly setup: MobilePluginSetup;
}

export declare function definePlugin(setup: MobilePluginSetup): MobilePluginDefinition;
