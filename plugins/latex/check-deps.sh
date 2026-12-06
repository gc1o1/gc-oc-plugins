#!/usr/bin/env bash
#
# check-deps.sh — check the external programs the latex plugin uses with its
# default "auto" configuration, and optionally install what is missing.
#
# Usage:
#   ./check-deps.sh             Report availability and print install commands.
#   ./check-deps.sh --install   Install missing packages with the OS package manager.
#
# Exit status: 0 when a TeX engine and a PDF rasterizer are available (or were
# installed), 1 when something is still missing, 2 on bad usage.
#
# The check covers the default pdfCommand/pngCommand values. If you configured
# explicit commands, or set pngCommand to "none" because you only need the PDF,
# missing auto-detected tools are harmless.
#
set -u

usage() {
    cat <<'EOF'
Usage: ./check-deps.sh [--install]

  --install   Install missing packages with the system package manager.
  -h, --help  Show this help.

Without --install the script only reports what is missing and prints the
commands that would install it.
EOF
}

MODE=check
case "${1:-}" in
    ""|--check) ;;
    --install) MODE=install ;;
    -h|--help) usage; exit 0 ;;
    *) echo "check-deps.sh: unknown option: $1" >&2; usage >&2; exit 2 ;;
esac
if [ "$#" -gt 1 ]; then
    echo "check-deps.sh: too many arguments" >&2
    usage >&2
    exit 2
fi

have() {
    command -v "$1" >/dev/null 2>&1
}

first_present() {
    local name
    for name in "$@"; do
        if have "$name"; then
            printf '%s' "$name"
            return 0
        fi
    done
    return 1
}

PDF_NAMES=(pdflatex xelatex lualatex tectonic latexmk)
PNG_NAMES=(pdftoppm mutool gs gswin64c gswin32c magick)

# Detect the platform and an available package manager. Package managers are
# preferred over /etc/os-release so the check works in containers and on
# derivatives without extra parsing.
case "$(uname -s 2>/dev/null || true)" in
    Linux) OS=linux ;;
    Darwin) OS=macos ;;
    MINGW*|MSYS*|CYGWIN*) OS=windows ;;
    *) OS=unknown ;;
esac

PKG=none
if [ "$OS" = "linux" ]; then
    if have apt-get; then PKG=apt
    elif have dnf; then PKG=dnf
    elif have pacman; then PKG=pacman
    elif have zypper; then PKG=zypper
    elif have apk; then PKG=apk
    fi
elif [ "$OS" = "macos" ] && have brew; then
    PKG=brew
fi

case "$OS:$PKG" in
    linux:apt) LABEL="Debian/Ubuntu" ;;
    linux:dnf) LABEL="Fedora/RHEL" ;;
    linux:pacman) LABEL="Arch Linux" ;;
    linux:zypper) LABEL="openSUSE" ;;
    linux:apk) LABEL="Alpine Linux" ;;
    macos:brew) LABEL="macOS (Homebrew)" ;;
    *) LABEL="" ;;
esac

pdf_packages() {
    case "$OS:$PKG" in
        linux:apt) printf '%s' "texlive-latex-base texlive-latex-recommended" ;;
        linux:dnf) printf '%s' "texlive-scheme-basic texlive-geometry texlive-tools" ;;
        linux:pacman) printf '%s' "texlive-basic texlive-latex" ;;
        linux:zypper) printf '%s' "texlive-latex texlive-geometry" ;;
        linux:apk) printf '%s' "texlive texmf-dist" ;;
        macos:brew) printf '%s' "tectonic" ;;
    esac
}

png_packages() {
    case "$OS:$PKG" in
        linux:apt|linux:dnf|linux:apk) printf '%s' "poppler-utils" ;;
        linux:pacman) printf '%s' "poppler" ;;
        linux:zypper) printf '%s' "poppler-tools" ;;
        macos:brew) printf '%s' "poppler" ;;
    esac
}

print_command() {
    local packages="$1"
    case "$OS:$PKG" in
        linux:apt) echo "  sudo apt-get install -y $packages" ;;
        linux:dnf) echo "  sudo dnf install -y $packages" ;;
        linux:pacman) echo "  sudo pacman -S --needed $packages" ;;
        linux:zypper) echo "  sudo zypper install -y $packages" ;;
        linux:apk) echo "  sudo apk add $packages" ;;
        macos:brew) echo "  brew install $packages" ;;
    esac
}

print_manual() {
    case "$OS" in
        windows)
            echo "To install on Windows:"
            echo "  - TeX engine: MiKTeX (https://miktex.org/download) or TeX Live"
            echo "  - Page images: Poppler, Ghostscript or MuPDF"
            echo "  Add the executable directories to PATH, then restart OpenCode."
            ;;
        *)
            echo "Install one TeX engine (${PDF_NAMES[*]}) and one PDF rasterizer"
            echo "(${PNG_NAMES[*]}) with your platform's package manager, then put"
            echo "them on PATH. See the plugin README for platform examples."
            ;;
    esac
}

run_root() {
    if [ "$(id -u 2>/dev/null || printf '1')" -eq 0 ]; then
        "$@"
    elif have sudo; then
        sudo "$@"
    else
        echo "check-deps.sh: cannot install: not root and sudo is unavailable" >&2
        return 1
    fi
}

install_packages() {
    local packages="$1"
    # $packages is a deliberately unquoted list of package names.
    # shellcheck disable=SC2086
    case "$OS:$PKG" in
        linux:apt) run_root apt-get install -y $packages ;;
        linux:dnf) run_root dnf install -y $packages ;;
        linux:pacman) run_root pacman -S --needed --noconfirm $packages ;;
        linux:zypper) run_root zypper --non-interactive install $packages ;;
        linux:apk) run_root apk add $packages ;;
        macos:brew) brew install $packages ;;
        *) return 1 ;;
    esac
}

pdf_found=""
png_found=""
pdf_note=""

detect() {
    pdf_found="$(first_present "${PDF_NAMES[@]}")" || pdf_found=""
    pdf_note=""
    # latexmk alone cannot compile: its built-in rule invokes pdflatex.
    if [ "$pdf_found" = "latexmk" ] && ! have pdflatex; then
        pdf_note="latexmk also needs pdflatex on PATH"
        pdf_found=""
    fi
    png_found="$(first_present "${PNG_NAMES[@]}")" || png_found=""
}

report_tools() {
    if [ -n "$pdf_found" ]; then
        printf '  pdf  ok      %s (%s)\n' "$pdf_found" "$(command -v "$pdf_found")"
    else
        printf '  pdf  MISSING none of %s found on PATH\n' "${PDF_NAMES[*]}"
        if [ -n "$pdf_note" ]; then
            printf '       note: %s\n' "$pdf_note"
        fi
    fi
    if [ -n "$png_found" ]; then
        printf '  png  ok      %s (%s)\n' "$png_found" "$(command -v "$png_found")"
    else
        printf '  png  MISSING none of %s found on PATH\n' "${PNG_NAMES[*]}"
    fi
}

print_missing_commands() {
    if [ -n "$LABEL" ]; then
        echo "Install the missing tools on $LABEL:"
        if [ -z "$pdf_found" ]; then
            packages="$(pdf_packages)"
            if [ -n "$packages" ]; then print_command "$packages"; fi
        fi
        if [ -z "$png_found" ]; then
            packages="$(png_packages)"
            if [ -n "$packages" ]; then print_command "$packages"; fi
        fi
    else
        print_manual
    fi
}

detect
echo "latex: checking external tools (default auto configuration)"
report_tools

if [ -n "$pdf_found" ] && [ -n "$png_found" ]; then
    echo "latex: all required external tools are available."
    exit 0
fi

if [ "$MODE" = "install" ]; then
    echo
    if [ -z "$LABEL" ]; then
        echo "latex: no supported package manager detected; install manually:"
        print_manual
        exit 1
    fi
    echo "latex: installing missing tools ($LABEL)..."
    failed=0
    if [ -z "$pdf_found" ]; then
        packages="$(pdf_packages)"
        if [ -n "$packages" ]; then
            echo "  TeX engine: $packages"
            install_packages "$packages" || { echo "  !! TeX engine installation failed" >&2; failed=1; }
        fi
    fi
    if [ -z "$png_found" ]; then
        packages="$(png_packages)"
        if [ -n "$packages" ]; then
            echo "  PDF rasterizer: $packages"
            install_packages "$packages" || { echo "  !! PDF rasterizer installation failed" >&2; failed=1; }
        fi
    fi
    detect
    echo
    echo "latex: after installation"
    report_tools
    if [ -n "$pdf_found" ] && [ -n "$png_found" ]; then
        echo "latex: all required external tools are available."
        echo "Restart OpenCode so the plugin picks up the updated PATH."
        exit 0
    fi
    echo "latex: some tools are still missing." >&2
    if [ "$failed" -eq 0 ]; then
        echo "If a package manager reported success, open a new shell (or add the" >&2
        echo "tool directory to PATH) and run this check again." >&2
    fi
    echo
    print_missing_commands
    exit 1
fi

echo
print_missing_commands
echo
echo "Or re-run: ./check-deps.sh --install"
echo "The page-image rasterizer is optional: set pngCommand to \"none\" to keep only the PDF."
echo "If you configured pdfCommand/pngCommand explicitly, this check may not apply."
exit 1
