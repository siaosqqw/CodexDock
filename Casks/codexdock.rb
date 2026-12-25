cask "codexdock" do
  version "0.12.10"
  sha256 "62c20ca94506f7b49d83bc39adfb6114d10ea13e7e48162651de9fe933ff215e"

  url "https://github.com/siaosqqw/CodexDock/releases/download/v#{version}/CodexDock_#{version}_universal.dmg"
  name "CodexDock"
  desc "Desktop manager for Codex accounts, sessions and local API services"
  homepage "https://github.com/siaosqqw/CodexDock"

  auto_updates true
  depends_on macos: :monterey

  app "CodexDock.app"
end
