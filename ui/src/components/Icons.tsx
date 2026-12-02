import type { IconComponent, IconProps } from "reicon-react/createIcon";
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
import { NoteSquare as SquarePenGlyph } from "reicon-react/icons/NoteSquare";
import { TerminalSquare as SquareTerminalGlyph } from "reicon-react/icons/TerminalSquare";
import { DocumentFavorite as StampGlyph } from "reicon-react/icons/DocumentFavorite";
import { Target as TargetGlyph } from "reicon-react/icons/Target";
import { SearchStatus as TextSearchGlyph } from "reicon-react/icons/SearchStatus";
import { TimerStart as TimerResetGlyph } from "reicon-react/icons/TimerStart";
import { Trash2 as Trash2Glyph } from "reicon-react/icons/Trash2";
import { Undo as Undo2Glyph } from "reicon-react/icons/Undo";
import { Upload as UploadGlyph } from "reicon-react/icons/Upload";
import { UserEdit as UserRoundCogGlyph } from "reicon-react/icons/UserEdit";
import { Users as UsersGlyph } from "reicon-react/icons/Users";
import { Designtools as WrenchGlyph } from "reicon-react/icons/Designtools";
import { X as XGlyph } from "reicon-react/icons/X";

type Fixed = "size" | "weight" | "strokeWidth" | "fill" | "width" | "height";
type Props = Omit<IconProps, Fixed>;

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
export const SquarePen = outline(SquarePenGlyph);
export const SquareTerminal = outline(SquareTerminalGlyph);
export const Stamp = outline(StampGlyph);
export const Target = outline(TargetGlyph);
export const TextSearch = outline(TextSearchGlyph);
export const TimerReset = outline(TimerResetGlyph);
export const Trash2 = outline(Trash2Glyph);
export const Undo2 = outline(Undo2Glyph);
export const Upload = outline(UploadGlyph);
export const UserRoundCog = outline(UserRoundCogGlyph);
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
