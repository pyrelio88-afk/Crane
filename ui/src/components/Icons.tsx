import { createIcon, type IconComponent, type IconProps } from "reicon-react/createIcon";
import { Activity as ActivityGlyph } from "reicon-react/icons/Activity";
import { AlertCircle as AlertCircleGlyph } from "reicon-react/icons/AlertCircle";
import { AlertTriangle as AlertTriangleGlyph } from "reicon-react/icons/AlertTriangle";
import { Window as AppWindowGlyph } from "reicon-react/icons/Window";
import { Archive as ArchiveGlyph } from "reicon-react/icons/Archive";
import { ArchiveUp as ArchiveRestoreGlyph } from "reicon-react/icons/ArchiveUp";
import { ArrowDown as ArrowDownGlyph } from "reicon-react/icons/ArrowDown";
import { ArrowLeft as ArrowLeftGlyph } from "reicon-react/icons/ArrowLeft";
import { ArrowRight as ArrowRightGlyph } from "reicon-react/icons/ArrowRight";
import { ArrowSwapHorizontal as ArrowRightLeftGlyph } from "reicon-react/icons/ArrowSwapHorizontal";
import { ArrowUp as ArrowUpGlyph } from "reicon-react/icons/ArrowUp";
import { AtSign as AtSignGlyph } from "reicon-react/icons/AtSign";
import { Award as AwardGlyph } from "reicon-react/icons/Award";
import { ChartBar as BarChart3Glyph } from "reicon-react/icons/ChartBar";
import { Bell as BellGlyph } from "reicon-react/icons/Bell";
import { AddressBook as BookUserGlyph } from "reicon-react/icons/AddressBook";
import { BookmarkAdd as BookmarkPlusGlyph } from "reicon-react/icons/BookmarkAdd";
import { FaceScanSquare as BotGlyph } from "reicon-react/icons/FaceScanSquare";
import { CalendarDate as CalendarClockGlyph } from "reicon-react/icons/CalendarDate";
import { Camera as CameraGlyph } from "reicon-react/icons/Camera";
import { Check as CheckGlyph } from "reicon-react/icons/Check";
import { CheckRead as CheckCheckGlyph } from "reicon-react/icons/CheckRead";
import { CheckCircle as CheckCircle2Glyph } from "reicon-react/icons/CheckCircle";
import { ChevronDown as ChevronDownGlyph } from "reicon-react/icons/ChevronDown";
import { ChevronLeft as ChevronLeftGlyph } from "reicon-react/icons/ChevronLeft";
import { ChevronRight as ChevronRightGlyph } from "reicon-react/icons/ChevronRight";
import { CircleGraph as CircleDashedGlyph } from "reicon-react/icons/CircleGraph";
import { RecordCircle as CircleDotGlyph } from "reicon-react/icons/RecordCircle";
import { UserCircle as CircleUserRoundGlyph } from "reicon-react/icons/UserCircle";
import { CloseCircle as CircleXGlyph } from "reicon-react/icons/CloseCircle";
import { Clock3 as Clock3Glyph } from "reicon-react/icons/Clock3";
import { Cloud as CloudGlyph } from "reicon-react/icons/Cloud";
import { Code2 as Code2Glyph } from "reicon-react/icons/Code2";
import { Align3Vertical as Columns3Glyph } from "reicon-react/icons/Align3Vertical";
import { Copy as CopyGlyph } from "reicon-react/icons/Copy";
import { ArrowLeftDown as CornerDownLeftGlyph } from "reicon-react/icons/ArrowLeftDown";
import { Cpu as CpuGlyph } from "reicon-react/icons/Cpu";
import { ArchiveBox as DatabaseBackupGlyph } from "reicon-react/icons/ArchiveBox";
import { Download as DownloadGlyph } from "reicon-react/icons/Download";
import { ArrowUpRight as ExternalLinkGlyph } from "reicon-react/icons/ArrowUpRight";
import { FileCheck as FileCheckGlyph } from "reicon-react/icons/FileCheck";
import { CodeFile as FileCodeGlyph } from "reicon-react/icons/CodeFile";
import { DocumentPrevious as FileDiffGlyph } from "reicon-react/icons/DocumentPrevious";
import { FileText as FileTextGlyph } from "reicon-react/icons/FileText";
import { FileUp as FileUpGlyph } from "reicon-react/icons/FileUp";
import { Files as FilesGlyph } from "reicon-react/icons/Files";
import { ChevronExpandY as FoldVerticalGlyph } from "reicon-react/icons/ChevronExpandY";
import { Folder as FolderGlyph } from "reicon-react/icons/Folder";
import { FolderFiles as FolderGit2Glyph } from "reicon-react/icons/FolderFiles";
import { FolderMove as FolderInputGlyph } from "reicon-react/icons/FolderMove";
import { FolderMinus as FolderMinusGlyph } from "reicon-react/icons/FolderMinus";
import { FolderOpen as FolderOpenGlyph } from "reicon-react/icons/FolderOpen";
import { FolderPlus as FolderPlusGlyph } from "reicon-react/icons/FolderPlus";
import { FolderOpen3 as FolderSearchGlyph } from "reicon-react/icons/FolderOpen3";
import { Gauge as GaugeGlyph } from "reicon-react/icons/Gauge";
import { BranchDown as GitBranchGlyph } from "reicon-react/icons/BranchDown";
import { RouteTrack as GitCommitVerticalGlyph } from "reicon-react/icons/RouteTrack";
import { SquareTransferH as GitCompareGlyph } from "reicon-react/icons/SquareTransferH";
import { Hierarchy as GitPullRequestGlyph } from "reicon-react/icons/Hierarchy";
import { Globe as GlobeGlyph } from "reicon-react/icons/Globe";
import { More as GripVerticalGlyph } from "reicon-react/icons/More";
import { HardDrive as HardDriveGlyph } from "reicon-react/icons/HardDrive";
import { History as HistoryGlyph } from "reicon-react/icons/History";
import { Image as ImageGlyph } from "reicon-react/icons/Image";
import { ImagePlus as ImagePlusGlyph } from "reicon-react/icons/ImagePlus";
import { Import as ImportGlyph } from "reicon-react/icons/Import";
import { Inbox as InboxGlyph } from "reicon-react/icons/Inbox";
import { CircleInfo as InfoGlyph } from "reicon-react/icons/CircleInfo";
import { Key as KeyGlyph } from "reicon-react/icons/Key";
import { Keyboard as KeyboardGlyph } from "reicon-react/icons/Keyboard";
import { Laptop as LaptopGlyph } from "reicon-react/icons/Laptop";
import { Layers as LayersGlyph } from "reicon-react/icons/Layers";
import { Link2 as Link2Glyph } from "reicon-react/icons/Link2";
import { ListCheck as ListChecksGlyph } from "reicon-react/icons/ListCheck";
import { Filter as ListFilterGlyph } from "reicon-react/icons/Filter";
import { ListCheck2 as ListPlusGlyph } from "reicon-react/icons/ListCheck2";
import { LockKeyhole as LockKeyholeGlyph } from "reicon-react/icons/LockKeyhole";
import { Login as LogInGlyph } from "reicon-react/icons/Login";
import { Maximize2 as Maximize2Glyph } from "reicon-react/icons/Maximize2";
import { MessageCircle as MessageCircleGlyph } from "reicon-react/icons/MessageCircle";
import { ChatPlus as MessageSquarePlusGlyph } from "reicon-react/icons/ChatPlus";
import { MessageText as MessageSquareTextGlyph } from "reicon-react/icons/MessageText";
import { Messages as MessagesSquareGlyph } from "reicon-react/icons/Messages";
import { Mic as MicGlyph } from "reicon-react/icons/Mic";
import { MicOff as MicOffGlyph } from "reicon-react/icons/MicOff";
import { ExitFullscreen as Minimize2Glyph } from "reicon-react/icons/ExitFullscreen";
import { Minus as MinusGlyph } from "reicon-react/icons/Minus";
import { Monitor as MonitorGlyph } from "reicon-react/icons/Monitor";
import { MoreH as MoreHorizontalGlyph } from "reicon-react/icons/MoreH";
import { DiagramTree as NetworkGlyph } from "reicon-react/icons/DiagramTree";
import { AlertSquare as OctagonAlertGlyph } from "reicon-react/icons/AlertSquare";
import { Palette as PaletteGlyph } from "reicon-react/icons/Palette";
import { SidebarLeft as PanelLeftCloseGlyph } from "reicon-react/icons/SidebarLeft";
import { SidebarLeft2 as PanelLeftOpenGlyph } from "reicon-react/icons/SidebarLeft2";
import { SidebarRight as PanelRightGlyph } from "reicon-react/icons/SidebarRight";
import { SidebarRight2 as PanelRightOpenGlyph } from "reicon-react/icons/SidebarRight2";
import { Layout as PanelsTopLeftGlyph } from "reicon-react/icons/Layout";
import { Paperclip as PaperclipGlyph } from "reicon-react/icons/Paperclip";
import { Pause as PauseGlyph } from "reicon-react/icons/Pause";
import { PenLine as PenLineGlyph } from "reicon-react/icons/PenLine";
import { Pin as PinGlyph } from "reicon-react/icons/Pin";
import { PinOff as PinOffGlyph } from "reicon-react/icons/PinOff";
import { Play as PlayGlyph } from "reicon-react/icons/Play";
import { Plug as PlugGlyph } from "reicon-react/icons/Plug";
import { Plus as PlusGlyph } from "reicon-react/icons/Plus";
import { Puzzle as PuzzleGlyph } from "reicon-react/icons/Puzzle";
import { Refresh as RefreshCwGlyph } from "reicon-react/icons/Refresh";
import { RotateLeft as RotateCcwGlyph } from "reicon-react/icons/RotateLeft";
import { Route as RouteGlyph } from "reicon-react/icons/Route";
import { Router as RouterGlyph } from "reicon-react/icons/Router";
import { BillList as ScrollTextGlyph } from "reicon-react/icons/BillList";
import { Search as SearchGlyph } from "reicon-react/icons/Search";
import { Server as ServerGlyph } from "reicon-react/icons/Server";
import { Settings as SettingsGlyph } from "reicon-react/icons/Settings";
import { Share as ShareGlyph } from "reicon-react/icons/Share";
import { Shield as ShieldGlyph } from "reicon-react/icons/Shield";
import { ShieldAlert as ShieldAlertGlyph } from "reicon-react/icons/ShieldAlert";
import { ShieldCheck as ShieldCheckGlyph } from "reicon-react/icons/ShieldCheck";
import { ShieldOff as ShieldOffGlyph } from "reicon-react/icons/ShieldOff";
import { Tuning as SlidersHorizontalGlyph } from "reicon-react/icons/Tuning";
import { Mobile as SmartphoneGlyph } from "reicon-react/icons/Mobile";
import { Sparkles as SparklesGlyph } from "reicon-react/icons/Sparkles";
import { Stop as SquareGlyph } from "reicon-react/icons/Stop";
import { TerminalSquare as SquareTerminalGlyph } from "reicon-react/icons/TerminalSquare";
import { DocumentFavorite as StampGlyph } from "reicon-react/icons/DocumentFavorite";
import { Target as TargetGlyph } from "reicon-react/icons/Target";
import { SearchStatus as TextSearchGlyph } from "reicon-react/icons/SearchStatus";
import { TimerStart as TimerResetGlyph } from "reicon-react/icons/TimerStart";
import { Trash2 as Trash2Glyph } from "reicon-react/icons/Trash2";
import { Undo as Undo2Glyph } from "reicon-react/icons/Undo";
import { Upload as UploadGlyph } from "reicon-react/icons/Upload";
import { Users as UsersGlyph } from "reicon-react/icons/Users";
import { Designtools as WrenchGlyph } from "reicon-react/icons/Designtools";
import { X as XGlyph } from "reicon-react/icons/X";

type Fixed = "size" | "weight" | "strokeWidth" | "fill" | "width" | "height";
type Props = Omit<IconProps, Fixed>;

/*
 * iter-1203 鹤图标集，方案 C「东方笔意」（user #8 「图标要与鹤相关、有个性」, the user picked C on 2026-12-04): every line is a
 * brush stroke (round pressed start, tapered lift), boxes are written like 口 in separate strokes, solid parts are paper-cut.
 * The strokes are outlines filled in currentColor (no stroke at all); the red crown (丹顶) is the one element marked
 * class="crane-crown" and painted var(--crane-crown, currentColor): #D8343A light / #F0565B dark (tokens.css), monochrome
 * where the token is missing. Source: out/iter-1203/icon-redesign/C (src/gen_c.py), paths shortened for the bundle
 * (2-decimal relative coordinates, near-collinear points dropped, each glyph's strokes merged into one path with one
 * winding direction; resvg check: no pixel moves more than 48/255 at 16–96 px, only along stroke overlaps).
 * Through the same outline() wrapper as every icon (16px, reicon class); outline() drops a caller's fill / strokeWidth,
 * which leaves these fills alone (they sit on the shapes, not on the root svg element). Every other small icon stays Reicon.
 *  - CraneTerrace: 云栖台: a crane (body dab, S neck, beak, crown) standing on one leg on a terrace stroke
 *  - CraneQuill: 新建会话: a crane-feather quill over a page written as 口, crown dot as the ink drop
 *  - CraneBot: 添加 Bot: a bot head in three strokes, crown ball as the antenna, eye and crane beak
 *  - CraneProjectAdd: 添加项目: a folder in brush strokes with a plus
 *  - CraneSettings: 设置: a brush-ring gear, crown at the hub
 *  - CraneCompute: Code 算力舱: a chip with pins carrying a crane head (eye, beak, crown)
 *  - CraneBotAccounts: Bot 账号与平台: a card in front of a second card, crane head and neck, two lines
 *  - CraneAddMember: 添加成员: a person with a crane head (crown cap, beak) and a plus
 */
const CraneTerraceGlyph = createIcon("CraneTerrace", {
  O: `<path d="M14.85 9.71l.18.9-.29.88-.7.61-.9.18-.88-.29-.15-.07-.17-.03-.37-.01-.38.02-.37-.01-.38-.04-.61-.03-.62.02-.43-.01-.45-.07-.71-.17-1.03-.28-.55-.12-.27-.05-.56-.07-.56-.01-.54.05-.27.05-.25.07-.25.09-.24.12-.11.02-.1-.03-.08-.08-.02-.11.03-.1.08-.08.24-.13.23-.15.45-.33.44-.37.67-.61.7-.62.5-.41.26-.19.27-.18.56-.33.29-.14.3-.12.31-.1.31-.07.32-.05.32-.02.66.01.32.02.67.07.33.05.34.07.33.08.34.1.33.14.32.17.62.4.91.66zM13.5 11.61l-.5.14-.5-.13-.36-.37-.14-.5.13-.5.14-.28.11-.29.08-.28.07-.42.01-.28-.02-.28-.04-.3-.11-.48-.1-.36-.11-.45-.04-.25-.03-.53.02-.27.05-.29.09-.28.11-.28.16-.27.19-.25.22-.22.25-.19.26-.16.27-.11.27-.08.27-.06.26-.03.49-.01.35.09.26.26.09.35-.09.35-.26.26-.35.09-.28.04-.23.1-.16.14-.11.24-.01.35.03.34.07.38.15.57.1.43.07.47.03.48v.25l-.04.5-.1.48-.14.47-.18.44-.33.62zM15.85 5.29l-.19-.4.04-.43.26-.36.4-.19.43.04.72.24.47.21.44.25.33.21.43.3.64.46.33.22.33.2.33.18.51.23-.02.12-.08.01-.36-.12-.5-.11-.51-.08-.26-.03-.65-.05-.13-.02-.65-.06-.51-.08-.5-.12-.36-.12-.58-.24zM8.94 12.93l.24-.24.32-.09.33.09.23.24.09.32.04 1.69v.5l.01.17v1.52l-.06.68-.05.33-.12.68-.07.5-.03.34-.01.34-.05.18-.13.13-.18.05-.18-.05-.13-.13-.05-.18-.01-.34-.03-.34-.07-.5-.12-.68-.07-.5-.04-.51v-1.52l.01-.17v-.5l.04-1.69zM9.54 17.1l-.31-.06-.23-.21-.1-.29.06-.31.21-.23.87-.64.4-.26.13-.05.21-.04.24-.01.3-.03.21-.06.21-.09.09.02.07.06.03.09-.02.09-.21.21-.16.25-.17.35-.12.18-.1.1-.22.16-.34.22-.18.1-.4.25-.18.1zM3.35 21.4l-.4-.32-.18-.48.08-.5.32-.4.48-.18 1.25-.18.41-.07.83-.11.42-.04.84-.06 2.09-.1 1.67-.04h1.67l.41.01.42.03.42.04.83.11.41.07 1.24.24.42.09 1.23.24.82.14.83.1.41.03.16.05.12.13.03.17-.05.16-.13.12-.17.03-.41-.02h-.41l-.42.01-.82.06-.42.04-.82.1-.83.11-.82.12-.83.1-.81.07-.41.02h-1.64l-.41.01h-.41l-.4.01h-.41l-2.04.05-1.22.05-.81.02h-.82l-.41.01-.81.04z" fill="currentColor"/><circle cx="15.25" cy="4.5" r="1.6" fill="currentColor"/><circle cx="15" cy="2.25" r="1.05" class="crane-crown" style="fill:var(--crane-crown,currentColor)"/>`,
});
const CraneQuillGlyph = createIcon("CraneQuill", {
  O: `<path d="M11.92 4.02l.31.31.11.42-.11.42-.31.31-.42.11-.99.02-1 .03-1.98.1-.9.05-.43.19-.26.33-.09.48v.99l.01.99v1l.01.99v1.99l.01.99v2.98l.03.75.18.37.33.22.61.06h2.98l.99.01h1.99l.99.02 1 .05.99.07.99.08.72.02.55-.24.38-.54.12-.87.08-.99.07-.99.04-1 .01-.99.05-.16.11-.11.16-.05.16.05.11.11.05.16.01.99.04 1 .07.99.08.99.03 1.12-.51 1.22-1.08.84-1.25.25-.99.08-.99.07-1 .05-.99.02h-1.99l-.99.01h-2.98l-1.35-.17-1.3-.87-.69-1.39-.07-1.23v-2.98l.01-.99v-1.99l.01-.99v-1l.01-.99v-.99l.33-1.45 1.03-1.15 1.42-.46 1.1.03 1.98.1 1 .03.99.02zM8.5 16.06l-.19.08-.2-.02-.17-.12-.08-.19.02-.2.16-.44.14-.44.12-.46.22-.93.1-.47.22-.97.12-.49.13-.49.15-.49.17-.48.19-.48.21-.46.24-.45.26-.43.3-.41.33-.38.7-.72.38-.33.4-.31.42-.28.44-.25.45-.22.47-.2.47-.18.48-.16.48-.15.97-.25.96-.22 1.4-.33.89-.26.43-.16.43-.17.11.01.04.1-.02.06-.45.23-.39.23-.38.26-.36.28-.35.3-.34.33-.32.33-.6.71-.56.73-1.04 1.45-.51.68-.54.63-.28.29-.86.87-.3.27-.64.53-.34.26-1.06.79-.7.57-.34.3-.33.32-.32.33-.29.34-.28.36-.24.38-.22.4-.18.4z" fill="currentColor"/><circle cx="7.1" cy="16.9" r="1.2" class="crane-crown" style="fill:var(--crane-crown,currentColor)"/>`,
});
const CraneBotGlyph = createIcon("CraneBot", {
  O: `<path d="M3.29 8.34l.3-.3.41-.12.41.12.3.3.12.41.01.26.05.27.18.78.05.26.03.27.01.79.02.78v.79l.01.26v1.32l-.02.52-.09.79-.14.78-.04.27-.1.52-.12.79-.03.26-.04.53v.26l-.09.3-.22.22-.3.09-.3-.09-.22-.22-.08-.3-.01-.26-.04-.53-.03-.26-.12-.79-.1-.52-.04-.27-.14-.78-.09-.79-.02-.52v-1.32l.01-.26v-.79l.02-.78.01-.79.03-.27.05-.26.18-.78.05-.27.01-.26zM3.84 9.21l-.3-.3-.11-.41.11-.41.3-.3.41-.12.54-.01.55-.05 1.63-.18.54-.05.54-.03h.55l.54-.01h.55l.54-.01h.54l.55-.01h1.63l.54-.01h.54l.8.06.97.46.68.88.21.98v.57l-.01.54v1.63l-.01.55v.54l-.01.54-.02.55-.07.54-.08.55-.22 1.08-.12.55-.1.54-.08.54-.06.55-.03.54-.05.19-.14.14-.19.05-.19-.05-.14-.14-.05-.19-.03-.54-.06-.55-.08-.54-.1-.54-.12-.55-.22-1.08-.08-.55-.07-.54-.02-.55-.01-.54v-.54l-.01-.55v-1.63l-.01-.54v-.52l.01-.05h-.83l-.54-.01h-1.63l-.55-.01h-.54l-.54-.01h-.55l-.54-.01h-.55l-.54-.03-.54-.05-1.63-.18-.55-.05-.54-.02zM4.12 19.9l-.27-.28-.1-.37.1-.37.27-.28.38-.1.26-.02.27-.04.52-.11.53-.1.52-.03.52-.01h.53l.26-.01h.53l.26-.01h1.58l.52.02.79.09.79.13.52.1.79.13.78.09.53.02.25.07.18.18.07.25-.07.25-.18.18-.25.07-.53.02-.78.09-.79.13-.52.1-.79.13-.79.09-.52.02h-1.58l-.26-.01h-.53l-.26-.01h-.53l-.52-.01-.52-.03-.53-.1-.52-.11-.27-.04-.26-.02zM10.44 8.65l-.29.29-.4.11-.4-.11-.29-.29-.11-.4-.05-.69-.01-.27v-.62l.07-.28.21-.48.07-.2.03-.21.06-.24.18-.18.24-.06.24.06.18.18.06.24.03.21.07.2.21.48.07.28v.62l-.01.27-.05.69zM14.59 13.21l-.32-.71.07-.77.45-.64.71-.32.77.07 1.11.32.4.17.52.3.64.45.39.29.4.28.56.34.28.14.29.13.3.1.3.08.3.04.1.07-.01.12-.11.05-.16-.01h-.46l-.16.01-.48.06-.66.12-.16.04-.68.14-.68.12-.69.06h-.17l-.5-.03-.32-.06-.32-.08-.77-.3-.3-.13zM6.41 16.83l-.24-.24-.1-.34.1-.34.24-.24.34-.1h.06l.25-.08.19-.03.44-.02h.62l.19.01.19.05.37.18.19.04.26.08.19.19.07.26-.07.26-.19.19-.45.12-.37.18-.19.05-.19.01h-.62l-.44-.02-.19-.03-.25-.08h-.06z" fill="currentColor"/><circle cx="9.75" cy="3.75" r="1.75" class="crane-crown" style="fill:var(--crane-crown,currentColor)"/><circle cx="11" cy="12.75" r="1.35" fill="currentColor"/>`,
});
const CraneProjectAddGlyph = createIcon("CraneProjectAdd", {
  O: `<path d="M3.04 5.34l.3-.3.41-.12.41.12.3.3.12.41.01.31.05.32.18.93.05.31.03.32.01.94.02.93v.94l.01.31v1.56l-.02.63-.02.31-.06.63-.16 1.25-.05.31-.08.63-.07.62-.05.62-.02.63-.09.33-.24.24-.33.09-.33-.09-.24-.24-.09-.33-.02-.63-.05-.62-.07-.62-.08-.63-.05-.31-.16-1.25-.06-.63-.02-.31-.02-.63v-1.56l.01-.31v-.94l.02-.93.01-.94.03-.32.05-.31.18-.93.05-.32.01-.31zM3.52 5.75l-.35-.21-.19-.36.02-.41.21-.35.36-.19.76-.17.76-.16.76-.13.77-.11.78-.07.78-.02.79.04 1.37.78.43.6.42.6.43.6-.4-.06h1.46l.74-.01h5.13l.92.04 1.27.65.61 1.27.02.9v1.47l-.01.73v.74l-.03.73-.05.73-.09.74-.1.73-.22 1.47-.1.73-.08.73-.05.74-.02.73-.05.18-.14.14-.18.05-.18-.05-.14-.14-.05-.18-.02-.73-.05-.74-.08-.73-.1-.73-.22-1.47-.1-.73-.09-.74-.05-.73-.03-.73v-.74l-.01-.73v-1.47l-.01-.56-.03-.03-.54-.01h-5.13l-.74-.01h-1.46l-1.43-.91-.42-.6-.83-1.21.19.14-.67-.09-.68-.06-.69-.05-.69-.02-.7.02-.69.06-.68.12zM3.88 19.9l-.28-.28-.1-.37.1-.37.28-.28.37-.1.39-.02.39-.04.77-.11.78-.1.38-.02 1.16-.02h.78l.39-.01h.77l.39-.01h2.33l.77.02.77.06.39.04 2.72.35.77.08.78.06.77.02.22.06.17.17.06.22-.06.23-.17.16-.22.06-.77.02-.78.06-.77.08-2.72.35-.39.04-.77.06-.77.02h-2.33l-.39-.01h-.77l-.39-.01h-.78l-1.16-.02-.38-.02-.78-.1-.77-.11-.39-.04-.39-.02zM4.25 9.17l-.17-.18-.07-.24.07-.25.17-.17.25-.07.16-.01.33-.08.48-.13.17-.02.81-.02h.81l.16-.01h.65l.33.02.49.09.32.08.49.14.49.12.32.06.49.04.11.03.07.07.03.11-.03.11-.07.07-.11.03-.49.04-.32.06-.49.12-.49.14-.32.08-.49.09-.33.02h-.65l-.16-.01h-.81l-.81-.02-.17-.02-.48-.13-.33-.08-.16-.01zM8.55 14.53l-.33-.33-.12-.45.12-.45.33-.33.45-.12.3-.03.6-.1.3-.02.6-.01.6-.02h1.2l.45.01.45.04.3.08.3.1.6.17.3.03.32.09.24.24.09.32-.09.33-.24.23-.32.09-.3.03-.6.17-.3.1-.3.08-.45.04-.45.01h-1.2l-.6-.02-.6-.01-.3-.02-.6-.1-.3-.03zM11.22 10.3l.33-.33.45-.12.45.12.33.33.12.45.03.3.1.6.02.3.01.6.02.6v1.2l-.01.45-.02.3-.06.3-.1.3-.12.3-.1.3-.06.3-.01.15-.08.3-.22.22-.3.08-.3-.08-.22-.22-.08-.3-.01-.15-.06-.3-.1-.3-.12-.3-.1-.3-.06-.3-.02-.3-.01-.45v-1.2l.02-.6.01-.6.02-.3.1-.6.03-.3z" fill="currentColor"/>`,
});
const CraneSettingsGlyph = createIcon("CraneSettings", {
  O: `<path d="M18.51 8.11l-.1.57-.37.44-.53.19-.57-.1-.44-.37-.33-.42-.38-.37-.41-.33-.45-.29-.47-.24-.49-.18-.5-.14-.51-.1-.52-.04h-.51l-.51.03-.51.09-.49.13-.48.18-.46.23-.43.27-.41.31-.37.34-.34.39-.3.41-.26.44-.21.46-.17.48-.12.5-.07.5-.02.51.02.51.08.5.12.49.17.48.22.46.26.44.3.41.34.38.38.34.4.31.44.26.45.23.48.17.5.13.5.08.51.04.51-.01.51-.05.51-.09.5-.13.5-.17.48-.22.47-.26.44-.31.42-.36.39-.4.35-.44.3-.48.25-.51.2-.54.13-.56.07-.58.01-.59-.07-.58.03-.3.17-.25.28-.13.3.03.25.17.13.28.09.69.04.7-.02.71-.08.7-.14.7-.2.69-.27.67-.33.65-.4.63-.46.58-.52.54-.58.49-.62.43-.68.36-.71.29-.74.21-.77.12-.77.04-.77-.04-.77-.12-.75-.19-.73-.27-.7-.33-.67-.41-.62-.46-.57-.52-.52-.58-.47-.63-.39-.66-.34-.71-.26-.73-.18-.75-.12-.77-.04-.78.04-.77.11-.77.19-.76.26-.73.33-.7.4-.67.46-.62.52-.58.57-.52.62-.47.66-.4.7-.34.73-.26.75-.2.76-.11.77-.05.77.05.77.12.74.2.71.28.68.34.65.4.6.47.55.51.5.56.46.6zM17.22 15.52l-.29-.69.1-.74.46-.6.69-.29.74.1.5.21.63.25.93.4.3.34.06.03.51.39.24.59-.08.63-.39.51-.59.24-.77-.1-.23.03h-.15l-.37-.14-.69-.29-.19-.07-.56-.24-.25-.1zM13.2 18.18l.29-.69.6-.46.74-.1.69.29.46.6.1.25.24.56.07.19.29.69.14.37v.15l-.03.23.1.77-.24.59-.51.39-.63.08-.59-.24-.39-.51-.03-.06-.34-.3-.4-.93-.25-.63-.21-.5zM8.48 17.22l.69-.29.74.1.6.46.29.69-.1.74-.21.5-.25.63-.4.93-.34.3-.03.06-.39.51-.59.24-.63-.08-.51-.39-.24-.59.1-.77-.03-.23v-.15l.14-.37.29-.69.07-.19.24-.56.1-.25zM5.82 13.2l.69.29.46.6.1.74-.29.69-.6.46-.25.1-.56.24-.19.07-.69.29-.37.14h-.15l-.23-.03-.77.1-.59-.24-.39-.51-.08-.63.24-.59.51-.39.06-.03.2-.24.16-.14.19-.07.68-.29.63-.25.5-.21zM6.78 8.48l.29.69-.1.74-.46.6-.69.29-.74-.1-.5-.21-.63-.25-.68-.29-.19-.07-.16-.14-.2-.24-.06-.03-.51-.39-.24-.59.08-.63.39-.51.59-.24.77.1.23-.03h.15l.37.14.69.29.19.07.56.24.25.1zM10.8 5.82l-.29.69-.6.46-.74.1-.69-.29-.46-.6-.1-.25-.24-.56-.07-.19-.29-.69-.14-.37v-.15l.03-.23-.1-.77.24-.59.51-.39.63-.08.59.24.39.51.03.06.24.2.14.16.07.19.29.68.25.63.21.5zM15.52 6.78l-.69.29-.74-.1-.6-.46-.29-.69.1-.74.21-.5.25-.63.29-.68.07-.19.14-.16.24-.2.03-.06.39-.51.59-.24.63.08.51.39.24.59-.1.77.03.23v.15l-.14.37-.29.69-.07.19-.24.56-.1.25zM18.18 10.8l-.69-.29-.46-.6-.1-.74.29-.69.6-.46.25-.1.56-.24.19-.07.69-.29.37-.14h.15l.23.03.77-.1.59.24.39.51.08.63-.24.59-.51.39-.06.03-.3.34-.93.4-.63.25-.5.21z" fill="currentColor"/><circle cx="12" cy="12" r="2" class="crane-crown" style="fill:var(--crane-crown,currentColor)"/>`,
});
const CraneComputeGlyph = createIcon("CraneCompute", {
  O: `<path d="M5.6 6.12l.28-.27.37-.1.37.1.28.27.1.38.02.28.09.55.06.27.1.55.03.55.01.55v.55l.01.27v.55l.01.28v1.65l-.02.55-.04.55-.1.82-.12.83-.07.55-.09.83-.02.27-.02.55-.08.3-.22.22-.3.08-.3-.08-.22-.22-.08-.3-.02-.55-.02-.27-.09-.83-.07-.55-.12-.83-.1-.82-.04-.55-.02-.55v-1.65l.01-.28v-.55l.01-.27v-.55l.01-.55.03-.55.1-.55.06-.27.09-.55.02-.28zM6.12 6.65l-.27-.27-.1-.38.1-.38.27-.27.38-.1.57-.02.57-.04.57-.05.57-.06 1.14-.1.57-.02.57-.01h.57l.57-.01h1.14l.57-.01h1.14l.57-.01h1.14l.97.15.88.66.46 1.08.01.68v1.14l-.01.57v1.14l-.01.57v1.14l-.03.57-.05.57-.08.57-.2 1.14-.11.57-.09.57-.08.57-.05.57-.02.57-.05.18-.12.12-.18.05-.18-.05-.12-.12-.05-.18-.02-.57-.05-.57-.08-.57-.09-.57-.11-.57-.2-1.14-.08-.57-.05-.57-.03-.57v-1.14l-.01-.57v-1.14l-.01-.57v-1.6l-.01.04-.15.01h-1.14l-.57-.01h-1.14l-.57-.01h-1.14l-.57-.01h-.57l-.57-.01-.57-.02-1.14-.1-.57-.06-.57-.05-.57-.04-.57-.02zM6.39 18.37l-.26-.26-.09-.36.09-.36.26-.26.36-.09.27-.02.27-.04 1.07-.2.27-.02h.27l.81-.02h.53l.27-.01h.81l.27-.01h1.07l.27.01.54.04.54.06.53.08.81.14.81.12.53.06.54.04h.27l.24.07.17.17.07.24-.07.24-.17.17-.24.07h-.27l-.54.04-.53.06-.81.12-.81.14-.53.08-.54.06-.54.04-.27.01h-1.07l-.27-.01h-.81l-.27-.01h-.53l-1.08-.02-.27-.02-1.07-.2-.27-.04-.27-.02zM10.16 5.88l-.28.28-.38.11-.38-.11-.28-.28-.11-.38v-.08l-.08-.45v-1.64l.03-.16.13-.37.04-.15.01-.15.09-.32.23-.23.32-.09.32.09.23.23.09.32.01.15.04.15.13.37.03.16v1.64l-.08.45v.08zM15.16 5.88l-.28.28-.38.11-.38-.11-.28-.28-.11-.38v-.08l-.08-.45v-1.64l.03-.16.13-.37.04-.15.01-.15.09-.32.23-.23.32-.09.32.09.23.23.09.32.01.15.04.15.13.37.03.16v1.64l-.08.45v.08zM8.84 18.12l.28-.28.38-.11.38.11.28.28.11.38.01.15.07.37v1.66l-.03.14-.13.38-.04.15-.01.15-.09.32-.23.23-.32.09-.32-.09-.23-.23-.09-.32-.01-.15-.04-.15-.13-.38-.03-.14v-1.66l.07-.37.01-.15zM13.84 18.12l.28-.28.38-.11.38.11.28.28.11.38.01.15.07.37v1.66l-.03.14-.13.38-.04.15-.01.15-.09.32-.23.23-.32.09-.32-.09-.23-.23-.09-.32-.01-.15-.04-.15-.13-.38-.03-.14v-1.66l.07-.37.01-.15zM5.88 8.84l.28.28.11.38-.11.38-.28.28-.38.11h-.08l-.45.08h-1.64l-.16-.03-.37-.13-.15-.04-.15-.01-.32-.09-.23-.23-.09-.32.09-.32.23-.23.32-.09.15-.01.15-.04.37-.13.16-.03h1.64l.45.08h.08zM5.88 13.84l.28.28.11.38-.11.38-.28.28-.38.11h-.08l-.45.08h-1.64l-.16-.03-.37-.13-.15-.04-.15-.01-.32-.09-.23-.23-.09-.32.09-.32.23-.23.32-.09.15-.01.15-.04.37-.13.16-.03h1.64l.45.08h.08zM18.12 10.16l-.28-.28-.11-.38.11-.38.28-.28.38-.11.15-.01.37-.07h1.66l.14.03.38.13.15.04.15.01.32.09.23.23.09.32-.09.32-.23.23-.32.09-.15.01-.15.04-.38.13-.14.03h-1.66l-.37-.07-.15-.01zM18.12 15.16l-.28-.28-.11-.38.11-.38.28-.28.38-.11.15-.01.37-.07h1.66l.14.03.38.13.15.04.15.01.32.09.23.23.09.32-.09.32-.23.23-.32.09-.15.01-.15.04-.38.13-.14.03h-1.66l-.37-.07-.15-.01zM11.7 12.83l-.22-.35-.01-.42.2-.36.35-.22.42-.01.62.13.17.06.33.15.25.14.4.25.32.22.4.25.41.21.47.16v.12l-.08.02-.18-.04-.45-.04-.37.01-1.14.12-.56.01-.27-.03-.27-.05-.43-.13z" fill="currentColor"/><circle cx="10.75" cy="12.5" r="1.9" fill="currentColor"/><circle cx="10.6" cy="9.4" r="1" class="crane-crown" style="fill:var(--crane-crown,currentColor)"/>`,
});
const CraneBotAccountsGlyph = createIcon("CraneBotAccounts", {
  O: `<path d="M6.18 4.3l-.23-.23-.09-.32.09-.32.23-.23.32-.09.62-.01 1.25-.06 1.25-.08.62-.03 1.25-.02h.63l.62-.01h1.87l.63-.01h3.74l.81.08.84.34.69.65.39.83.1.82-.03.65-.05.63-.04.62-.06.63-.1 1.24-.06.63-.15 1.87-.04.62-.06 1.25-.02 1.25-.03.1-.07.07-.1.03-.1-.03-.07-.07-.03-.1-.02-1.25-.06-1.25-.04-.62-.15-1.87-.06-.63-.1-1.24-.06-.63-.04-.62-.05-.63-.03-.59-.09-.4-.16-.3-.22-.19-.32-.12-.42-.05h-3.74l-.63-.01h-1.87l-.62-.01h-.63l-1.25-.02-.62-.03-1.25-.08-1.25-.06-.62-.01zM2.35 6.88l.27-.28.38-.1.38.1.27.28.1.37.02.29.04.3.11.59.1.58.03.59.01.59v.59l.01.29v.59l.01.29v1.76l-.02.59-.04.59-.1.88-.12.88-.07.59-.09.88-.02.29-.02.59-.08.3-.22.22-.3.08-.3-.08-.22-.22-.08-.3-.02-.59-.02-.29-.09-.88-.07-.59-.12-.88-.1-.88-.04-.59-.02-.59v-1.76l.01-.29v-.59l.01-.29v-.59l.01-.59.03-.59.1-.58.11-.59.04-.3.02-.29zM2.88 7.4l-.28-.28-.1-.37.1-.37.28-.28.37-.1.68-.02.68-.04.68-.05.69-.06 1.36-.1.68-.02.68-.01h.68l.69-.01h1.36l.68-.01h1.36l.69-.01h2.04l.75.01 1.05.27.89.67.54.97.15 1-.01.69v1.36l-.01.68v1.36l-.03.69-.05.68-.08.68-.2 1.36-.11.68-.09.69-.08.68-.05.68-.02.68-.05.18-.12.12-.18.05-.18-.05-.12-.12-.05-.18-.02-.68-.05-.68-.08-.68-.09-.69-.11-.68-.2-1.36-.08-.68-.05-.68-.03-.69v-1.36l-.01-.68v-1.36l-.01-.69-.03-.33-.13-.22-.19-.14-.26-.07h-2.65l-.69-.01h-1.36l-.68-.01h-1.36l-.69-.01h-.68l-.68-.01-.68-.02-1.36-.1-.69-.06-.68-.05-.68-.04-.68-.02zM3.14 20.12l-.26-.26-.09-.36.09-.36.26-.26.36-.09.38-.02.38-.04 1.53-.2.38-.02h.38l1.14-.02h.77l.38-.01h1.14l.38-.01h1.53l.38.01.76.04.76.06.77.08 1.14.14 1.14.12.77.06.76.04h.38l.24.07.17.17.07.24-.07.24-.17.17-.24.07h-.38l-.76.04-.77.06-1.14.12-1.14.14-.77.08-.76.06-.76.04-.38.01h-1.53l-.38-.01h-1.14l-.38-.01h-.77l-.38-.01-1.14-.01-.38-.02-1.53-.2-.38-.04-.38-.02zM8.72 12.28l-.19-.33-.01-.39.2-.34.33-.19.39-.01.25.05.4.11.24.1.38.21.88.6.3.18.31.15.32.11.05.05-.05.09-.29-.05-.34-.03h-.26l-.44.03-.35.04-.45.03h-.43l-.25-.03-.33-.08-.32-.1zM6.57 12.38l.37-.13.38.07.3.25.13.37-.07.38-.12.31-.12.42-.08.43-.03.22-.03.44v.34l.02.34-.01.22-.08.97.03.5.09.36.02.19-.08.18-.16.11-.19.02-.18-.08-.11-.16-.05-.12-.24-.49-.27-.5-.18-.39-.14-.4-.06-.29-.03-.43v-.29l.03-.43.08-.58.03-.15.16-.56.21-.55.13-.27zM12.17 15.58l-.25-.25-.08-.33.08-.33.25-.25.33-.08.6-.04h2.5l.3.06.4.1.2.01.26.08.19.19.07.26-.07.26-.19.19-.26.08-.2.01-.4.1-.3.06h-2.5l-.6-.04zM12.17 17.83l-.25-.25-.08-.33.08-.33.25-.25.33-.08.6-.04h2.5l.3.06.4.1.2.02.26.07.19.19.07.26-.07.26-.19.19-.26.07-.2.02-.4.1-.3.06h-2.5l-.6-.04z" fill="currentColor"/><circle cx="7.75" cy="11.75" r="1.75" fill="currentColor"/><circle cx="7.6" cy="8.9" r=".95" class="crane-crown" style="fill:var(--crane-crown,currentColor)"/>`,
});
const CraneAddMemberGlyph = createIcon("CraneAddMember", {
  O: `<path d="M9.93 9.13l-.33-.53-.02-.62.29-.55.53-.33.62-.02.62.11.36.09.35.14.22.12.33.22.41.33.29.26.19.19.48.44.4.32.4.26.22.1.06.08-.09.11-.39-.13-.35-.07-.37-.03-.5.01-.51.04-.13.02-.74.06h-.48l-.34-.04-.22-.05-.32-.11-.43-.13zM3.38 20.75l-.33.25-.41.05-.39-.17-.25-.33-.05-.41.05-.46.09-.94.07-.47.1-.48.15-.48.2-.46.26-.43.29-.42.33-.4.35-.37.39-.35.42-.32.45-.28.47-.24.49-.2.51-.16.51-.11.52-.08.52-.03.52.01.51.05.52.1.5.16.48.2.46.26.42.29.39.34.36.36.32.39.28.4.24.42.21.43.18.44.16.44.13.44.11.43.09.44.08.44.07.44-.02.21-.13.16-.19.09-.21-.02-.16-.13-.09-.19-.08-.39-.11-.38-.15-.37-.17-.36-.2-.33-.23-.32-.25-.29-.27-.26-.28-.24-.29-.21-.31-.18-.31-.16-.31-.13-.32-.11-.31-.08-.63-.13-.32-.05-.32-.03h-.32l-.33.02-.31.04-.31.06-.3.09-.3.12-.28.13-.27.17-.26.18-.24.2-.24.23-.42.51-.18.28-.4.58-.2.31-.19.33-.17.34-.13.36-.09.37zM15.05 17.03l-.33-.33-.12-.45.12-.45.33-.33.45-.12.3-.03.6-.1.6-.03.75-.01.15-.01h1.2l.45.01.45.04.3.08.6.19.3.08.3.03.32.09.24.24.09.32-.09.32-.24.24-.32.09-.3.03-.3.08-.6.19-.3.08-.45.04-.45.01h-1.2l-.6-.02-.6-.01-.3-.02-.6-.1-.3-.03zM17.72 12.8l.33-.33.45-.12.45.12.33.33.12.45.03.3.1.6.02.3.01.6.02.6v1.2l-.01.45-.04.45-.14.45-.12.3-.1.3-.06.3-.01.15-.08.3-.22.22-.3.08-.3-.08-.22-.22-.08-.3-.01-.15-.06-.3-.1-.3-.12-.3-.14-.45-.04-.45-.01-.45v-1.2l.02-.6.01-.6.02-.3.1-.6.03-.3z" fill="currentColor"/><circle cx="8.25" cy="8.5" r="3" fill="currentColor"/><path d="M6.35 6.2A3 3 0 0 1 10.15 6.2Q8.25 7.1 6.35 6.2Z" class="crane-crown" style="fill:var(--crane-crown,currentColor)"/>`,
});

/** The one interface icon size; with Reicon's 1.5 / 24 outline that is a 1px line everywhere. */
const ICON_SIZE = 16;

/*
 * One set, one weight, one size, one line: every interface icon is a Reicon Outline glyph at ICON_SIZE drawn in
 * currentColor. A caller can colour it (className, CSS or `color`) and label it, never resize or re-weight it: the fixed
 * props are dropped even when an untyped caller passes them (spec §5: 统一尺寸和线宽).
 */
function outline(Glyph: IconComponent) {
  function Icon(props: Props) {
    const { size: _size, weight: _weight, strokeWidth: _stroke, fill: _fill, width: _width, height: _height, ...rest } = props as IconProps;
    const labelled = Boolean(rest["aria-label"] || rest["aria-labelledby"]);
    return <Glyph
      aria-hidden={labelled ? undefined : true}
      role={labelled ? "img" : undefined}
      focusable="false"
      {...rest}
      data-icon={Glyph.displayName}
      weight="Outline"
      size={ICON_SIZE}
    />;
  }
  Icon.displayName = Glyph.displayName;
  return Icon;
}

export const Activity = outline(ActivityGlyph);
export const AlertCircle = outline(AlertCircleGlyph);
export const AlertTriangle = outline(AlertTriangleGlyph);
export const AppWindow = outline(AppWindowGlyph);
export const Archive = outline(ArchiveGlyph);
export const ArchiveRestore = outline(ArchiveRestoreGlyph);
export const ArrowDown = outline(ArrowDownGlyph);
export const ArrowLeft = outline(ArrowLeftGlyph);
export const ArrowRight = outline(ArrowRightGlyph);
export const ArrowRightLeft = outline(ArrowRightLeftGlyph);
export const ArrowUp = outline(ArrowUpGlyph);
export const AtSign = outline(AtSignGlyph);
export const Award = outline(AwardGlyph);
export const BarChart3 = outline(BarChart3Glyph);
export const Bell = outline(BellGlyph);
export const BookUser = outline(BookUserGlyph);
export const BookmarkPlus = outline(BookmarkPlusGlyph);
export const Bot = outline(BotGlyph);
export const CalendarClock = outline(CalendarClockGlyph);
export const Camera = outline(CameraGlyph);
export const Check = outline(CheckGlyph);
export const CheckCheck = outline(CheckCheckGlyph);
export const CheckCircle2 = outline(CheckCircle2Glyph);
export const ChevronDown = outline(ChevronDownGlyph);
export const ChevronLeft = outline(ChevronLeftGlyph);
export const ChevronRight = outline(ChevronRightGlyph);
export const CircleDashed = outline(CircleDashedGlyph);
export const CircleDot = outline(CircleDotGlyph);
export const CircleUserRound = outline(CircleUserRoundGlyph);
export const CircleX = outline(CircleXGlyph);
export const Clock3 = outline(Clock3Glyph);
export const Cloud = outline(CloudGlyph);
export const Code2 = outline(Code2Glyph);
export const Columns3 = outline(Columns3Glyph);
export const Copy = outline(CopyGlyph);
export const CornerDownLeft = outline(CornerDownLeftGlyph);
export const CraneAddMember = outline(CraneAddMemberGlyph);
export const CraneBot = outline(CraneBotGlyph);
export const CraneBotAccounts = outline(CraneBotAccountsGlyph);
export const CraneCompute = outline(CraneComputeGlyph);
export const CraneProjectAdd = outline(CraneProjectAddGlyph);
export const CraneQuill = outline(CraneQuillGlyph);
export const CraneSettings = outline(CraneSettingsGlyph);
export const CraneTerrace = outline(CraneTerraceGlyph);
export const Cpu = outline(CpuGlyph);
export const DatabaseBackup = outline(DatabaseBackupGlyph);
export const Download = outline(DownloadGlyph);
export const ExternalLink = outline(ExternalLinkGlyph);
export const FileCheck = outline(FileCheckGlyph);
export const FileCode = outline(FileCodeGlyph);
export const FileDiff = outline(FileDiffGlyph);
export const FileText = outline(FileTextGlyph);
export const FileUp = outline(FileUpGlyph);
export const Files = outline(FilesGlyph);
export const FoldVertical = outline(FoldVerticalGlyph);
export const Folder = outline(FolderGlyph);
export const FolderGit2 = outline(FolderGit2Glyph);
export const FolderInput = outline(FolderInputGlyph);
export const FolderMinus = outline(FolderMinusGlyph);
export const FolderOpen = outline(FolderOpenGlyph);
export const FolderPlus = outline(FolderPlusGlyph);
export const FolderSearch = outline(FolderSearchGlyph);
export const Gauge = outline(GaugeGlyph);
export const GitBranch = outline(GitBranchGlyph);
export const GitCommitVertical = outline(GitCommitVerticalGlyph);
export const GitCompare = outline(GitCompareGlyph);
export const GitPullRequest = outline(GitPullRequestGlyph);
export const Globe = outline(GlobeGlyph);
export const GripVertical = outline(GripVerticalGlyph);
export const HardDrive = outline(HardDriveGlyph);
export const History = outline(HistoryGlyph);
export const Image = outline(ImageGlyph);
export const ImagePlus = outline(ImagePlusGlyph);
export const Import = outline(ImportGlyph);
export const Inbox = outline(InboxGlyph);
export const Info = outline(InfoGlyph);
export const Key = outline(KeyGlyph);
export const Keyboard = outline(KeyboardGlyph);
export const Laptop = outline(LaptopGlyph);
export const Layers = outline(LayersGlyph);
export const Link2 = outline(Link2Glyph);
export const ListChecks = outline(ListChecksGlyph);
export const ListFilter = outline(ListFilterGlyph);
export const ListPlus = outline(ListPlusGlyph);
export const LockKeyhole = outline(LockKeyholeGlyph);
export const LogIn = outline(LogInGlyph);
export const Maximize2 = outline(Maximize2Glyph);
export const MessageCircle = outline(MessageCircleGlyph);
export const MessageSquarePlus = outline(MessageSquarePlusGlyph);
export const MessageSquareText = outline(MessageSquareTextGlyph);
export const MessagesSquare = outline(MessagesSquareGlyph);
export const Mic = outline(MicGlyph);
export const MicOff = outline(MicOffGlyph);
export const Minimize2 = outline(Minimize2Glyph);
export const Minus = outline(MinusGlyph);
export const Monitor = outline(MonitorGlyph);
export const MoreHorizontal = outline(MoreHorizontalGlyph);
export const Network = outline(NetworkGlyph);
export const OctagonAlert = outline(OctagonAlertGlyph);
export const Palette = outline(PaletteGlyph);
export const PanelLeftClose = outline(PanelLeftCloseGlyph);
export const PanelLeftOpen = outline(PanelLeftOpenGlyph);
export const PanelRight = outline(PanelRightGlyph);
export const PanelRightOpen = outline(PanelRightOpenGlyph);
export const PanelsTopLeft = outline(PanelsTopLeftGlyph);
export const Paperclip = outline(PaperclipGlyph);
export const Pause = outline(PauseGlyph);
export const PenLine = outline(PenLineGlyph);
export const Pin = outline(PinGlyph);
export const PinOff = outline(PinOffGlyph);
export const Play = outline(PlayGlyph);
export const Plug = outline(PlugGlyph);
export const Plus = outline(PlusGlyph);
export const Puzzle = outline(PuzzleGlyph);
export const RefreshCw = outline(RefreshCwGlyph);
export const RotateCcw = outline(RotateCcwGlyph);
export const Route = outline(RouteGlyph);
export const Router = outline(RouterGlyph);
export const ScrollText = outline(ScrollTextGlyph);
export const Search = outline(SearchGlyph);
export const Server = outline(ServerGlyph);
export const Settings = outline(SettingsGlyph);
export const Share = outline(ShareGlyph);
export const Shield = outline(ShieldGlyph);
export const ShieldAlert = outline(ShieldAlertGlyph);
export const ShieldCheck = outline(ShieldCheckGlyph);
export const ShieldOff = outline(ShieldOffGlyph);
export const SlidersHorizontal = outline(SlidersHorizontalGlyph);
export const Smartphone = outline(SmartphoneGlyph);
export const Sparkles = outline(SparklesGlyph);
export const Square = outline(SquareGlyph);
export const SquareTerminal = outline(SquareTerminalGlyph);
export const Stamp = outline(StampGlyph);
export const Target = outline(TargetGlyph);
export const TextSearch = outline(TextSearchGlyph);
export const TimerReset = outline(TimerResetGlyph);
export const Trash2 = outline(Trash2Glyph);
export const Undo2 = outline(Undo2Glyph);
export const Upload = outline(UploadGlyph);
export const Users = outline(UsersGlyph);
export const Wrench = outline(WrenchGlyph);
export const X = outline(XGlyph);

/*
 * Same meaning, same glyph (spec §5 按语义去重): these names are kept for their call sites but draw the glyph above.
 *   download status ↔ download, context gauge ↔ gauge, commit (horizontal / vertical) ↔ one commit glyph,
 *   edit ↔ rename (PenLine), refresh variants ↔ RefreshCw.
 */
export {
  AlertCircle as CircleAlert,
  Download as ArrowDownToLine,
  Gauge as CircleGauge,
  MoreHorizontal as Ellipsis,
  FileCode as FileCode2,
  GitCommitVertical as GitCommit,
  GitCommitVertical as GitCommitHorizontal,
  Key as KeyRound,
  PanelRight as PanelRightClose,
  PenLine as Pencil,
  RefreshCw as RefreshCcwDot,
};
