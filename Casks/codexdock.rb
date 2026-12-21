cask "codexdock" do
  version "0.12.6"
  sha256 "fec5144a889d7c5c05d577cfd515ae45b66908ae0d85741fca9cb24f45ca7fe1"

  url "https://github.com/siaosqqw/CodexDock/releases/download/v#{version}/CodexDock_#{version}_universal.dmg"
  name "CodexDock"
  desc "Desktop manager for Codex accounts, sessions and local API services"
  homepage "https://github.com/siaosqqw/CodexDock"

  auto_updates true
  depends_on macos: :monterey

  app "CodexDock.app"
end
