# CodeSangh -- Complete Project Architecture

``` mermaid
flowchart TD
    A["OPEN CODESANGH"]
    B["Landing Page"]
    C["Register / Login"]
    D["JWT Authentication"]
    E["Dashboard"]
    F["Create Project"]
    G[("PostgreSQL: Project + Owner")]
    H["Open Workspace"]
    I["Load Project + File Tree + Permissions"]
    J["Create Files / Folders"]
    K["Select Programming Language"]
    L["Monaco Code Editor"]
    M["Invite Collaborators"]
    N["Socket.IO Project + File Rooms"]
    O["Yjs Real-Time Editing"]
    P[("Persist Content + Yjs State")]
    Q["Run Code"]
    R["Docker Environment / Judge0"]
    S["Execution Result + History"]
    T["Debug Code"]
    U["Docker + DAP Adapter + Debugger"]
    V["Breakpoints + Variables + Call Stack"]
    W["Integrated Terminal"]
    X["Virtual Shell / Container PTY"]
    Y["Git Source Control"]
    Z["Status / Stage / Commit / Push"]
    AA["Environment Builder"]
    AB["Custom Docker Image"]
    AC["AI Assistant - Gemini"]
    AD["AI Suggestions / Code Apply"]
    AE["WebRTC Voice"]
    AF["Offer / Answer / ICE / Audio"]
    AG["Save, Synchronize and Complete Project"]
    AH["Leave Workspace / Cleanup"]

    A --> B --> C --> D --> E --> F --> G --> H
    H --> I --> J --> K --> L
    L --> M --> N --> O --> P
    O --> Q --> R --> S
    O --> T --> U --> V
    L --> W --> X
    L --> Y --> Z
    L --> AA --> AB
    L --> AC --> AD
    N --> AE --> AF
    S --> AG
    V --> AG
    X --> AG
    Z --> AG
    AB --> AG
    AD --> AG
    AF --> AG
    P --> AG --> AH
```
