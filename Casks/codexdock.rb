cask "codexdock" do
  version "0.12.8"
  sha256 "5f369b44f00f237dbb2f2ca43379b274aaac8a930b6250f44b7f81a768902d54"

  url "https://github.com/siaosqqw/CodexDock/releases/download/v#{version}/CodexDock_#{version}_universal.dmg"
  name "CodexDock"
  desc "Desktop manager for Codex accounts, sessions and local API services"
  homepage "https://github.com/siaosqqw/CodexDock"

  auto_updates true
  depends_on macos: :monterey

  app "CodexDock.app"
end
