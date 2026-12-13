/**
 * Crane control paths on a 24-unit grid. Reuse the same outer folds and frames
 * across related actions. Keep exports static and independent for tree shaking;
 * an app importing only Search must not receive the whole drawing family.
 */
const page = "M6.75 2.25H13l6.5 6V19.5q0 2.25-2.25 2.25H6.75q-2.25 0-2.25-2.25v-15q0-2.25 2.25-2.25ZM13 2.25v6h6.5";
const folder = "M4.5 3.75H9l3 3h7.5q2.25 0 2.25 2.25v9q0 2.25-2.25 2.25h-15q-2.25 0-2.25-2.25V6q0-2.25 2.25-2.25Z";
const panel = "M4.5 3.75h15q2.25 0 2.25 2.25v12q0 2.25-2.25 2.25h-15q-2.25 0-2.25-2.25V6q0-2.25 2.25-2.25Z";
const bubble = "M4.5 3h15q2.25 0 2.25 2.25v10.5q0 2.25-2.25 2.25h-9l-5.25 3.75V18H4.5q-2.25 0-2.25-2.25V5.25Q2.25 3 4.5 3Z";
const shield = "M12 2.25q4.5 2.5 8.25 3v5.25q0 7-8.25 11.25Q3.75 17.5 3.75 10.5V5.25Q7.5 4.75 12 2.25Z";
const circle = "M21.75 12a9.75 9.75 0 1 1-19.5 0 9.75 9.75 0 1 1 19.5 0Z";

// Navigation and editing
export const ArrowDown = "M12 3v17m-7-7 7 7 7-7";
export const ArrowLeft = "M21 12H4m7-7-7 7 7 7";
export const ArrowRight = "M3 12h17m-7-7 7 7-7 7";
export const ArrowRightLeft = "M3 7h17L16 3M21 17H4l4 4";
export const ArrowUp = "M12 21V4m-7 7 7-7 7 7";
export const ChevronLeft = "M15.3334 3.6667 7 12l8.3334 8.3333";
export const CornerDownLeft = "M20.25 4.5V12q0 3-3 3H3.75m5.25-5.25L3.75 15 9 20.25";
export const X = "M5.25 5.25l13.5 13.5M18.75 5.25l-13.5 13.5";
export const Minus = "M4.5 12h15";
export const Plus = "M3.75 12h16.5M12 3.75v16.5";
export const PenLine = "M3 17.25 16.5 3.75q1.5-1.5 3 0l.75.75q1.5 1.5 0 3L6.75 21l-4.5.75zM14.25 6 18 9.75M12 21h9";
export const Trash2 = "M3 6.75h18M9 6.75V4.5q0-1.5 1.5-1.5h3Q15 3 15 4.5v2.25M5.25 6.75l1 12.75Q6.4 21 8.25 21h7.5q1.85 0 2-1.5l1-12.75M10 10.5v6.75m4-6.75v6.75";
export const Pin = "M14.25 2.25l7.5 7.5-3.75.75-4.5 4.5-.75 4.5-8.25-8.25L9 10.5 13.5 6zM8.5 15.5 2.75 21.25";
export const PinOff = "M3 3l18 18M11.75 7.75 13.5 6l.75-3.75 7.5 7.5-3.75.75-2 2M9 10.5l-4.5.75 8.25 8.25.5-3.5M8.5 15.5 2.75 21.25";
export const LockKeyhole = "M7 9.75v-2.5a5 5 0 0 1 10 0v2.5M6 9.75h12q2.25 0 2.25 2.25v6.75Q20.25 21 18 21H6q-2.25 0-2.25-2.25V12Q3.75 9.75 6 9.75ZM12 14v2.75";
export const Undo2 = "M9 4.5 3 10.5l6 6M3 10.5h11q7 0 7 7v2";
export const Search = "M17.5 10.25a7.25 7.25 0 1 1-14.5 0 7.25 7.25 0 1 1 14.5 0ZM15.5 15.5l5.75 5.75";
export const MoreHorizontal = "M2.9 12a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0M10.4 12a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0M17.9 12a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0";
export const GripVertical = "M8.25 5.25h.15m6.9 0h.15M8.25 12h.15m6.9 0h.15M8.25 18.75h.15m6.9 0h.15";
export const Copy = "M9.75 8.25h9q2.25 0 2.25 2.25v8.25Q21 21 18.75 21h-9q-2.25 0-2.25-2.25V10.5q0-2.25 2.25-2.25ZM3 15V5.25Q3 3 5.25 3H15";
export const FoldVertical = "M6 3.75 12 9l6-5.25M6 20.25 12 15l6 5.25";

// Decisions and signals
export const AlertCircle = circle + " M12 6.75v6M12 17v.1";
export const AlertTriangle = "M10.25 4.25q1.75-3 3.5 0L21.5 18q1.5 2.75-1.75 2.75H4.25Q1 20.75 2.5 18ZM12 9v4.25m0 3.5v.1";
export const OctagonAlert = "M8.25 2.25h7.5l6 6v7.5l-6 6h-7.5l-6-6v-7.5zM12 6.75v6M12 17v.1";
export const CheckCheck = "M2 12.75l4.5 4.5 9-10.5M11 15.75l1.5 1.5 9-10.5";
export const CheckCircle2 = circle + " M7.5 12l3 3 6-6.5";
export const CircleDashed = "M10 2.5q2-.5 4 0M17.25 3.75q2 1.25 3 3M21.5 10q.5 2 0 4M20.25 17.25q-1.25 2-3 3M14 21.5q-2 .5-4 0M6.75 20.25q-2-1.25-3-3M2.5 14q-.5-2 0-4M3.75 6.75q1.25-2 3-3";
export const CircleDot = circle + " M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z";
export const CircleX = circle + " M8.75 8.75l6.5 6.5m0-6.5-6.5 6.5";
export const Clock3 = circle + " M12 6.75V12h5.25";
export const Activity = "M2.25 12h4.5l3-9 4.5 18 3-9h4.5";

// Workspace and identity
export const Settings = "M9.75 2.25h4.5l.75 3 2.25 1.25 3-.75 2 3.75-2.25 2v2L22 15l-2 3.5-3-.75-2 1.25-.75 2.75h-4.5L9 19l-2-1.25-3 .75L2 15l2-1.5v-2l-2.25-2 2-3.75 3 .75L9 5.25ZM15.25 12a3.25 3.25 0 1 1-6.5 0 3.25 3.25 0 1 1 6.5 0Z";
export const MessageCircle = "M4.5 16.5Q2.25 14 2.25 11.25c0-5 4.5-8.5 9.75-8.5s9.75 3.5 9.75 8.5S17.25 20 12 20q-2.25 0-4.25-.75L2.5 21.5ZM7.5 10h9M7.5 14H12";
export const Users = "M12.75 7.5a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM2.25 20.25q.25-5.5 6.5-5.5t6.5 5.5M16 4q3.25.5 3.25 3.5T16 11m1.5 4q4 .75 4.25 5.25";
export const ListChecks = "M2.25 6.75 4.5 9l4.5-5.25M12 6.75h9.75M2.25 16.5l2.25 2.25L9 13.5M12 16.5h9.75";
export const Gauge = "M4 19.5a9.75 9.75 0 1 1 16 0ZM12 15l5.25-6.75M6 11l1.5.75M12 6.75v1.5";
export const ShieldAlert = shield + " M12 7.5V12m0 3.5v.1";

// Documents, projects and revisions
export const Archive = "M3.75 3.75h16.5q1.5 0 1.5 1.5v3h-19.5v-3q0-1.5 1.5-1.5ZM4.5 8.25v10q0 2 2 2h11q2 0 2-2v-10M9 12h6";
export const ArchiveRestore = "M3.75 3.75h16.5q1.5 0 1.5 1.5v3h-19.5v-3q0-1.5 1.5-1.5ZM4.5 8.25v10q0 2 2 2H8m8 0h1.5q2 0 2-2v-10M12 21.75v-10m-3.75 3.75L12 11.75l3.75 3.75";
export const DatabaseBackup = "M3 6c0-4.5 18-4.5 18 0S3 10.5 3 6Zm0 0v12q0 3 8 3.25M21 6v4.5M3 12q0 2.75 8 3.25M14 16a4 4 0 1 1 .5 4M14 13v3.5h3.5";
export const Download = "M12 2.25V15M6.75 9.75 12 15l5.25-5.25M3 15v3.75Q3 21 5.25 21h13.5Q21 21 21 18.75V15";
export const Upload = "M12 15V2.25M6.75 7.5 12 2.25l5.25 5.25M3 15v3.75Q3 21 5.25 21h13.5Q21 21 21 18.75V15";
export const Import = "M3.75 2.25H13l5.75 5.5V10M12.75 2.25v5.5h6M3.75 2.25v17.5q0 2 2 2h13v-2M21.75 15H9M13 11l-4 4 4 4";
export const FileCheck = page + " M8.25 14.25l2.25 2.25 5.25-5.25";
export const FileCode = page + " M10.25 11.5 7.5 14.25 10.25 17M13.75 11.5l2.75 2.75L13.75 17";
export const FileDiff = page + " M8.25 11.75h4.5M10.5 9.5V14M8.25 17.25h7.5";
export const FileText = page + " M8.25 8.25h2.25M8.25 12.75h7.5M8.25 17.25h5.25";
export const FileUp = page + " M12 18v-7.5m-3.75 3.75L12 10.5l3.75 3.75";
export const Files = "M7.5 4.25q0-2 2-2H16l5 5V16q0 2-2 2H9.5q-2 0-2-2ZM15 2.25v6h6M3 6.75V19.5q0 2.25 2.25 2.25H16.5";
export const Folder = folder;
export const FolderPlus = folder + " M8.25 13.5h7.5M12 9.75v7.5";
export const FolderMinus = folder + " M8.25 13.5h7.5";
export const FolderOpen = "M2.25 18V5.75q0-2 2-2H9l3 3h6q2 0 2 2M2.25 18l2.5-6q.5-1.5 2.5-1.5H22l-2.5 7.75q-.5 2-2.5 2H4.5Q2.25 20.25 2.25 18Z";
export const FolderInput = "M10.5 20.25h-6q-2.25 0-2.25-2.25V6q0-2.25 2.25-2.25H9l3 3h7.5q2.25 0 2.25 2.25v1.5M21.75 15H10.5m4.5-4.5L10.5 15l4.5 4.5";
export const FolderGit2 = folder + " M8.25 9.75v6.75M8.25 13.5h4.5q3 0 3-3M8.25 16.5h.25m7.25-6.75H16";
export const FolderSearch = "M9 20.25H4.5q-2.25 0-2.25-2.25V6q0-2.25 2.25-2.25H9l3 3h7.5q2.25 0 2.25 2.25v1.5M19 14.5a4.25 4.25 0 1 1-8.5 0 4.25 4.25 0 1 1 8.5 0ZM18 17.75l3.75 3.75";
export const GitBranch = "M5 2.5v13M7.75 18.25a2.75 2.75 0 1 1-5.5 0 2.75 2.75 0 1 1 5.5 0ZM21.75 5.25a2.75 2.75 0 1 1-5.5 0 2.75 2.75 0 1 1 5.5 0ZM19 8c0 7-14 1.5-14 7.5";
export const GitCommitVertical = "M12 2.25v5.25m0 9v5.25M16.5 12a4.5 4.5 0 1 1-9 0 4.5 4.5 0 1 1 9 0Z";
export const GitCompare = "M2.5 6a3 3 0 1 0 6 0 3 3 0 1 0-6 0ZM15.5 18a3 3 0 1 0 6 0 3 3 0 1 0-6 0ZM5.5 9v6q0 3 3 3h3m-2.5-3 3 3-3 3M18.5 15V9q0-3-3-3h-3m2.5-3-3 3 3 3";
export const GitPullRequest = "M3 5.25a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0ZM3 18.75a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0ZM16 18.75a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0ZM5.5 8v8M18.5 16V9q0-3.75-3.75-3.75H12m3.25-3L12 5.25l3.25 3.25";
export const ScrollText = "M4.5 17V5.25q0-3 3-3H18q2.25 0 2.25 3v2.5H16.5M16.5 17V5.25q0-3 1.5-3M2.25 17.25H16.5v1.5q0 3 2.75 3t2.75-3M19.25 21.75H5.25q-3 0-3-3v-1.5M8 7.5h5M8 12h4";
export const TextSearch = "M2.25 4.5h19.5M2.25 10.5H9M2.25 16.5h4.5M18.75 14.25a4.5 4.5 0 1 1-9 0 4.5 4.5 0 1 1 9 0ZM18 17.25l3.75 4.5";

// Panels, terminals and controls
export const AppWindow = panel + " M2.25 8.25h19.5M6 6h.1m3.65 0h.1";
export const PanelLeftClose = panel + " M8.25 3.75v16.5M16.5 8.25 12.75 12l3.75 3.75";
export const PanelLeftOpen = panel + " M8.25 3.75v16.5M13.5 8.25 17.25 12l-3.75 3.75";
export const PanelRight = panel + " M15.75 3.75v16.5M7.5 8.25 11.25 12 7.5 15.75";
export const PanelRightOpen = panel + " M15.75 3.75v16.5M10.5 8.25 6.75 12l3.75 3.75";
export const PanelsTopLeft = panel + " M2.25 9h19.5M9 9v11.25";
export const Columns3 = panel + " M8.75 3.75v16.5M15.25 3.75v16.5";
export const SquareTerminal = panel + " M6 8.25 9.75 12 6 15.75M12.75 15.75H18";
export const Maximize2 = "M3 9V3h6M3 3l7 7M15 21h6v-6m0 6-7-7M15 3h6v6M9 21H3v-6";
export const Minimize2 = "M3 3l7 7m0-6v6H4M21 21l-7-7m6 0h-6v6M21 9V3h-6M9 21H3v-6";
export const Code2 = "M7.5 6.75 2.25 12l5.25 5.25M16.5 6.75 21.75 12l-5.25 5.25M14.25 3l-4.5 18";
export const ExternalLink = "M9.75 4.5H6q-3 0-3 3V18q0 3 3 3h10.5q3 0 3-3v-3.75M10.5 13.5 21 3m-7.5 0H21v7.5";
export const Inbox = "M2.25 13.5l3.5-9.75h12.5l3.5 9.75V18q0 2.25-2.25 2.25h-15q-2.25 0-2.25-2.25ZM2.25 13.5H8q.5 3.25 4 3.25t4-3.25h5.75";
export const ListPlus = "M3 5.25h18M3 12h9M3 18.75h6.75M13.5 16.5h8.25M17.625 12.375v8.25";
export const ListFilter = "M2.25 5.25h19.5M6 12h12M9.75 18.75h4.5";
export const SlidersHorizontal = "M2.25 6.75H6m5.5 0h10.25M2.25 17.25H12m5.5 0h4.25M11.5 6.75a2.75 2.75 0 1 1-5.5 0 2.75 2.75 0 1 1 5.5 0ZM17.5 17.25a2.75 2.75 0 1 1-5.5 0 2.75 2.75 0 1 1 5.5 0Z";
export const Keyboard = panel + " M6 8.25h.1m3.9 0h.1m3.9 0h.1m3.9 0h.1M6 12h.1m3.9 0h.1m3.9 0h.1m3.9 0h.1M8.25 15.75h7.5";
export const Laptop = "M4.5 15V6q0-2.25 2.25-2.25h10.5Q19.5 3.75 19.5 6v9M2.25 16.5h19.5l-1 3q-.25.75-2 .75H5.25q-1.75 0-2-.75Z";
export const Monitor = "M4.5 3.75h15q2.25 0 2.25 2.25v9q0 2.25-2.25 2.25h-15q-2.25 0-2.25-2.25V6q0-2.25 2.25-2.25ZM12 17.25V21M7.5 21h9";
export const Smartphone = "M7.5 2.25h9q2.25 0 2.25 2.25v15q0 2.25-2.25 2.25h-9q-2.25 0-2.25-2.25v-15q0-2.25 2.25-2.25ZM10.5 18h3";
export const Layers = "M12 2.25 22 7.5 12 12.75 2 7.5ZM2.25 12l9.75 5.25L21.75 12M2.25 16.5 12 21.75l9.75-5.25";

// Messages and media
export const AtSign = "M16.5 12a4.5 4.5 0 1 1-9 0 4.5 4.5 0 1 1 9 0ZM16.5 7.5v6.75c0 3.5 5.25 2.25 5.25-2.25a9.75 9.75 0 1 0-5 8.5";
export const BookUser = "M7.5 3h10.75q2 0 2 2v14q0 2-2 2H7.5q-3 0-3-3V6q0-3 3-3ZM2.25 8.25h4.5m-4.5 7.5h4.5M15.75 9a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM9.5 17.25q.5-3.25 3.75-3.25T17 17.25";
export const BookmarkPlus = "M5.25 21.75V4.5q0-2.25 2.25-2.25h9q2.25 0 2.25 2.25v17.25L12 17.25ZM9 9.75h6M12 6.75v6";
export const Camera = "M3.75 6.75H7L9.25 3h5.5L17 6.75h3.25q1.5 0 1.5 2v9.75q0 2-2 2H4.25q-2 0-2-2V8.75q0-2 1.5-2ZM16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0Z";
export const CircleUserRound = circle + " M15 9a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM5.5 19q1.75-4 6.5-4t6.5 4";
export const Image = panel + " M3 18l6-6 3.75 3.75L17.5 10l4.25 4.25M10 8.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0Z";
export const ImagePlus = "M12 3.75H4.5q-2.25 0-2.25 2.25v12q0 2.25 2.25 2.25h15q2.25 0 2.25-2.25v-6M3 18l6-5.25 3.75 3.75 4.5-4.5 4.5 4.5M9 8.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0ZM18 2.25v7.5M14.25 6h7.5";
export const MessageSquarePlus = bubble + " M8.25 10.5h7.5M12 6.75v7.5";
export const MessageSquareText = bubble + " M7.5 8.25h9M7.5 12.75h6";
export const MessagesSquare = "M5.25 17l4.5-3.5H14q2.5 0 2.5-2.5V5q0-2.5-2.5-2.5H4.75q-2.5 0-2.5 2.5v6q0 2.5 3 2.5ZM19.5 7.5q2.25 0 2.25 2.25V16q0 2.5-3 2.5V22l-4.5-3.5H10";
export const Mic = "M8.25 6a3.75 3.75 0 0 1 7.5 0v4.5a3.75 3.75 0 0 1-7.5 0ZM4.5 10.5a7.5 7.5 0 0 0 15 0M12 18v3.75";
export const MicOff = "M2.25 2.25l19.5 19.5M9.5 3a3.75 3.75 0 0 1 6.25 3v5.25M8.25 8.25v2.25A3.75 3.75 0 0 0 13 14M4.5 10.5A7.5 7.5 0 0 0 17 16.1M19.5 10.5q0 1.5-.5 2.5M12 18v3.75";
export const Palette = "M21.75 11.5C21.75 6 17.25 2.25 12 2.25a9.75 9.75 0 1 0 0 19.5c5 0-1.5-6 4.5-6q5.25 0 5.25-4.25ZM7.5 9H8M12 6.75h.5M16.5 9h.5M6.75 13.5h.5";
export const Paperclip = "M20.25 11.25 12 19.5a6 6 0 0 1-8.5-8.5l8-8a4 4 0 0 1 5.75 5.75l-8 8a2 2 0 0 1-2.75-2.9L14 6.25";
export const Pause = "M6 3.75h3v16.5H6ZM15 3.75h3v16.5h-3Z";
export const Play = "M5.25 4q0-2.25 2-1.25l13 8q2 1.25 0 2.5l-13 8q-2 1-2-1.25Z";
export const Square = "M6 4.5h12Q19.5 4.5 19.5 6v12q0 1.5-1.5 1.5H6q-1.5 0-1.5-1.5V6q0-1.5 1.5-1.5Z";
export const Stamp = "M4.5 21h15M3 17.25v-2.5q0-2 2.25-2H10V10c0-1.5-2-3-2-4.5a4 3.5 0 0 1 8 0c0 1.5-2 3-2 4.5v2.75h4.75q2.25 0 2.25 2v2.5Z";

// Systems, links and protection
export const Cloud = "M7.5 19.5a5.25 5.25 0 0 1-.75-10.45A6.75 6.75 0 0 1 19.5 11a4.5 4.5 0 0 1-2.25 8.5Z";
export const Globe = circle + " M12 2.25c-5.5 4.5-5.5 15 0 19.5 5.5-4.5 5.5-15 0-19.5ZM2.25 12h19.5";
export const HardDrive = "M2.25 14l3-10.25h13.5l3 10.25M4.5 12.75h15q2.25 0 2.25 2.25v3q0 2.25-2.25 2.25h-15q-2.25 0-2.25-2.25v-3q0-2.25 2.25-2.25ZM6 16.5h.25m3.5 0H10";
export const Key = "M11 9a5.5 5.5 0 1 1 4 4L7 21H2.5v-4.5ZM16.75 7h.25M6 13.5l3.25 3.25";
export const Link2 = "M9.75 7.5l2.75-2.75a5 5 0 1 1 7 7l-3 3M14.25 16.5l-2.75 2.75a5 5 0 1 1-7-7l3-3M8.25 15.75l7.5-7.5";
export const LogIn = "M11.25 3h7.5Q21 3 21 5.25v13.5Q21 21 18.75 21h-7.5M2.25 12h13.5M10.5 6.75 15.75 12l-5.25 5.25";
export const Network = "M9 2.25h6v6H9ZM2.25 15.75h6v6h-6ZM15.75 15.75h6v6h-6ZM12 8.25V12M5.25 15.75V12h13.5v3.75";
export const Plug = "M7.5 8.25V2.5m9 5.75V2.5M3 8.25h18M5.25 8.25V12a6.75 6.75 0 0 0 13.5 0V8.25M12 18.75v3";
export const Puzzle = "M3 4.5h6a3 3 0 1 1 6 0h5.25v6a3 3 0 1 0 0 6V21h-6a3 3 0 1 0-6 0H3v-6a3 3 0 1 0 0-6Z";
export const Route = "M8.25 5.25a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM21.75 18.75a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM8.25 5.25H18a3.375 3.375 0 1 1 0 6.75H6a3.375 3.375 0 1 0 0 6.75h9.75";
export const Router = "M4.5 12.75h15q2.25 0 2.25 2.25v3q0 2.25-2.25 2.25h-15q-2.25 0-2.25-2.25v-3q0-2.25 2.25-2.25ZM6 16.5h.25m3.5 0H10M5.25 12.75V6M18.75 12.75V6M8.5 5.25q3.5-3 7 0M11 8.25q1-1 2 0";
export const Server = "M5 3h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM5 14h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2v-3q0-2 2-2ZM6.75 6.5h.5m3 0H16M6.75 17.5h.5m3 0H16";
export const Share = "M12 2.25v12m-5.25-6.75L12 2.25l5.25 5.25M7.5 9.75H6q-2.25 0-2.25 2.25v6.75Q3.75 21 6 21h12q2.25 0 2.25-2.25V12q0-2.25-2.25-2.25H16.5";
export const Shield = shield;
export const ShieldCheck = shield + " M8.25 11.25l2.75 3 5-5.5";
export const ShieldOff = "M2.25 2.25l19.5 19.5M8 4q2-.75 4-1.75 4.5 2.5 8.25 3v5.25Q20.25 13 19 15.5M16.5 18.5 12 21.75Q3.75 17.5 3.75 10.5V6.75";
export const Wrench = "M21 6.5 17 10l-3.25-.5L13 6l3.5-3.5a6.5 6.5 0 0 0-7.75 8.25l-6 6a3 3 0 0 0 4.25 4.25l6-6a6.5 6.5 0 0 0 8-8.5ZM5.25 18.75h.25";

// Feedback, timing and utility
export const Award = "M18.25 8.5a6.25 6.25 0 1 1-12.5 0 6.25 6.25 0 1 1 12.5 0ZM8.25 14l-2 7.75L12 18.5l5.75 3.25-2-7.75";
export const BarChart3 = "M3 3v18h18M7.5 16.5V12M12.75 16.5V5.25M18 16.5V9";
export const Bell = "M3 17.25q2-3 2-7a7 7 0 0 1 14 0q0 4 2 7ZM9 20q3 3.5 6 0M12 2.25v1";
export const CalendarClock = "M10 20.25H5.25Q3 20.25 3 18V6.75Q3 4.5 5.25 4.5h13.5Q21 4.5 21 6.75v3M7.5 2.25v4.5m9-4.5v4.5M3 9.75h18M21.75 16.5a5.25 5.25 0 1 1-10.5 0 5.25 5.25 0 1 1 10.5 0ZM16.5 14v3H19";
export const History = "M3 3.75v6h6M3 9.75A9.25 9.25 0 1 1 4.5 18M12 6.75V12l4.5 2.25";
export const RefreshCw = "M3 9.75A9.5 9.5 0 0 1 20 6.5l1 2.5m0-6v6h-6M21 14.25A9.5 9.5 0 0 1 4 17.5L3 15m0 6v-6h6";
export const RotateCcw = "M3 3.75v6h6M3 9.75A9.25 9.25 0 1 1 4.5 18";
export const Sparkles = "M10.5 4.5q1.25 7.25 8.5 8.5-7.25 1.25-8.5 8.5Q9.25 14.25 2 13q7.25-1.25 8.5-8.5ZM18.75 2.25v5.5M16 5h5.5";
export const Target = "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM12 12h.15";
export const TimerReset = "M9 2.25h6M12 6V2.25M4.5 7v4.5H9M4.5 11.5A8 8 0 1 1 5 17.5M12 10v4l3.5 1.5";
