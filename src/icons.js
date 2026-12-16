// Every icon in the app comes from Kubai Icons (line style, https://github.com/kubai087/kubai-icons).
// One place sets the defaults: 16px, a 1.75 stroke that matches the UI text weight, and motion
// that plays when the surrounding button is hovered (state glyphs such as checks stay still).
import { createElement, forwardRef } from 'react';
import * as L from 'kubai-icons-react/line';

function make(Component, name) {
  const Icon = forwardRef(function Icon({ size = 16, strokeWidth = 1.75, trigger = 'auto', ...rest }, ref) {
    return createElement(Component, { ref, size, strokeWidth, trigger, ...rest });
  });
  Icon.displayName = name;
  return Icon;
}

export const Archive = make(L.Archive, 'Archive');
export const ArrowUp = make(L.ArrowUp, 'ArrowUp');
export const AudioLines = make(L.AudioLines, 'AudioLines');
export const BookOpen = make(L.BookOpen, 'BookOpen');
export const Bot = make(L.Bot, 'Bot');
export const Brain = make(L.Brain, 'Brain');
export const Bug = make(L.Bug, 'Bug');
export const Check = make(L.Check, 'Check');
export const ChevronDown = make(L.ChevronDown, 'ChevronDown');
export const ChevronRight = make(L.ChevronRight, 'ChevronRight');
export const ChevronUp = make(L.ChevronUp, 'ChevronUp');
export const Circle = make(L.Circle, 'Circle');
export const CircleCheck = make(L.CircleCheck, 'CircleCheck');
export const CircleDot = make(L.CircleDot, 'CircleDot');
export const ClipboardList = make(L.ClipboardList, 'ClipboardList');
export const Cpu = make(L.Cpu, 'Cpu');
export const ExternalLink = make(L.ExternalLink, 'ExternalLink');
export const FileDiff = make(L.FileDiff, 'FileDiff');
export const FilePlus = make(L.FilePlus, 'FilePlus');
export const FileSearch = make(L.FileSearch, 'FileSearch');
export const FileText = make(L.FileText, 'FileText');
export const Flag = make(L.Flag, 'Flag');
export const Folder = make(L.Folder, 'Folder');
export const FolderOpen = make(L.FolderOpen, 'FolderOpen');
export const GitBranch = make(L.GitBranch, 'GitBranch');
export const Globe = make(L.Globe, 'Globe');
export const ImageIcon = make(L.Image, 'ImageIcon');
export const Info = make(L.Info, 'Info');
export const KeyRound = make(L.KeyRound, 'KeyRound');
export const ListTodo = make(L.ListTodo, 'ListTodo');
export const ListTree = make(L.ListTree, 'ListTree');
export const LoaderCircle = make(L.LoaderCircle, 'LoaderCircle');
export const MessageCircle = make(L.MessageCircle, 'MessageCircle');
export const MessageCircleQuestion = make(L.MessageCircleQuestion, 'MessageCircleQuestion');
export const Send = make(L.Send, 'Send');
export const Mic = make(L.Mic, 'Mic');
export const PanelLeftClose = make(L.PanelLeftClose, 'PanelLeftClose');
export const PanelLeftOpen = make(L.PanelLeftOpen, 'PanelLeftOpen');
export const Paperclip = make(L.Paperclip, 'Paperclip');
export const Pencil = make(L.Pencil, 'Pencil');
export const Undo2 = make(L.Undo2, 'Undo2');
export const Coins = make(L.Coins, 'Coins');
export const Play = make(L.Play, 'Play');
export const Plug = make(L.Plug, 'Plug');
export const Plus = make(L.Plus, 'Plus');
export const Puzzle = make(L.Puzzle, 'Puzzle');
export const Rocket = make(L.Rocket, 'Rocket');
export const RotateCw = make(L.RotateCw, 'RotateCw');
export const Search = make(L.Search, 'Search');
export const Settings = make(L.Settings, 'Settings');
export const ShieldAlert = make(L.ShieldAlert, 'ShieldAlert');
export const ShieldCheck = make(L.ShieldCheck, 'ShieldCheck');
export const ShieldQuestion = make(L.ShieldQuestionMark, 'ShieldQuestion');
export const Sliders = make(L.Sliders, 'Sliders');
export const Sparkles = make(L.Sparkles, 'Sparkles');
export const Square = make(L.Square, 'Square');
export const SquarePen = make(L.SquarePen, 'SquarePen');
export const SquareTerminal = make(L.SquareTerminal, 'SquareTerminal');
export const TestTube = make(L.TestTube, 'TestTube');
export const Trash = make(L.Trash, 'Trash');
export const TriangleAlert = make(L.TriangleAlert, 'TriangleAlert');
export const X = make(L.X, 'X');
export const Zap = make(L.Zap, 'Zap');
export const AppWindow = make(L.AppWindow, 'AppWindow');
export const ArrowLeft = make(L.ArrowLeft, 'ArrowLeft');
export const ArrowRight = make(L.ArrowRight, 'ArrowRight');
export const Compass = make(L.Compass, 'Compass');
export const Expand = make(L.Expand, 'Expand');
export const Hand = make(L.Hand, 'Hand');
export const Gauge = make(L.Gauge, 'Gauge');
export const MousePointerClick = make(L.MousePointerClick, 'MousePointerClick');
export const PanelRightClose = make(L.PanelRightClose, 'PanelRightClose');
export const PanelRightOpen = make(L.PanelRightOpen, 'PanelRightOpen');
export const Shrink = make(L.Shrink, 'Shrink');
export const Terminal = make(L.Terminal, 'Terminal');
