import { Db, Collection, FindCursor } from "mongodb";
import { CacheService } from "../cache.service";
import { youtube_v3 } from "googleapis";
import {
  ChannelCache,
  SearchCache,
  VideoListCache,
} from "../analysis/analysis.types";
import { createHash } from "crypto";

describe("CacheService", () => {
  let cacheService: CacheService;
  let mockDb: jest.Mocked<Db>;
  let mockCollection: jest.Mocked<Collection>;

  beforeEach(() => {
    // Create mock collection with all necessary methods
    mockCollection = {
      findOne: jest.fn(),
      updateOne: jest.fn(),
      deleteOne: jest.fn(),
      find: jest.fn(),
    } as any;

    // Create mock database
    mockDb = {
      collection: jest.fn().mockReturnValue(mockCollection),
    } as any;

    // Initialize cache service with mock database
    cacheService = new CacheService(mockDb);

    // Clear all mocks before each test
    jest.clearAllMocks();
  });

  describe("storeCachedSearchResults and getCachedSearchResults", () => {
    it("should store and retrieve a valid search result", async () => {
      // Arrange
      const searchParams: youtube_v3.Params$Resource$Search$List = {
        q: "test query",
        maxResults: 10,
        type: "video",
        order: "relevance",
      };

      const searchResults: youtube_v3.Schema$SearchResult[] = [
        {
          id: { videoId: "video1" },
          snippet: {
            title: "Test Video 1",
            channelId: "channel1",
            description: "Test description",
          },
        },
        {
          id: { videoId: "video2" },
          snippet: {
            title: "Test Video 2",
            channelId: "channel2",
            description: "Test description 2",
          },
        },
      ];

      // Generate expected hash
      const paramsString = JSON.stringify(
        searchParams,
        Object.keys(searchParams).sort()
      );
      const expectedHash = createHash("sha256")
        .update(paramsString)
        .digest("hex");

      // Mock updateOne for storing
      mockCollection.updateOne.mockResolvedValue({
        acknowledged: true,
        modifiedCount: 1,
      } as any);

      // Act - Store the search results
      await cacheService.storeCachedSearchResults(searchParams, searchResults);

      // Assert - Verify updateOne was called correctly
      expect(mockDb.collection).toHaveBeenCalledWith("search_cache");
      expect(mockCollection.updateOne).toHaveBeenCalledWith(
        { searchParamsHash: expectedHash },
        {
          $set: expect.objectContaining({
            searchParamsHash: expectedHash,
            searchParams,
            results: searchResults,
            createdAt: expect.any(Date),
            expiresAt: expect.any(Date),
          }),
        },
        { upsert: true }
      );

      // Verify expiresAt is set correctly (24 hours in the future)
      const updateCall = mockCollection.updateOne.mock.calls[0];
      const setCacheDocument = updateCall[1].$set as SearchCache;
      const timeDiff =
        setCacheDocument.expiresAt.getTime() -
        setCacheDocument.createdAt.getTime();
      const hoursDiff = timeDiff / (1000 * 60 * 60);
      expect(hoursDiff).toBeCloseTo(24, 1);

      // Mock findOne for retrieval
      const futureDate = new Date(Date.now() + 1000 * 60 * 60); // 1 hour from now
      mockCollection.findOne.mockResolvedValue({
        searchParamsHash: expectedHash,
        searchParams,
        results: searchResults,
        createdAt: new Date(),
        expiresAt: futureDate,
      });

      // Act - Retrieve the search results
      const retrievedResults =
        await cacheService.getCachedSearchResults(searchParams);

      // Assert - Verify retrieval
      expect(mockCollection.findOne).toHaveBeenCalledWith({
        searchParamsHash: expectedHash,
        expiresAt: { $gt: expect.any(Date) },
      });
      expect(retrievedResults).toEqual(searchResults);
    });

    it("should return null when attempting to retrieve an expired search result", async () => {
      // Arrange
      const searchParams: youtube_v3.Params$Resource$Search$List = {
        q: "expired query",
        maxResults: 5,
      };

      const paramsString = JSON.stringify(
        searchParams,
        Object.keys(searchParams).sort()
      );
      const expectedHash = createHash("sha256")
        .update(paramsString)
        .digest("hex");

      // Mock findOne to return null (simulating that MongoDB filtered out the expired document)
      mockCollection.findOne.mockResolvedValue(null);

      // Act
      const result = await cacheService.getCachedSearchResults(searchParams);

      // Assert
      expect(result).toBeNull();
      expect(mockCollection.findOne).toHaveBeenCalledWith({
        searchParamsHash: expectedHash,
        expiresAt: { $gt: expect.any(Date) },
      });
    });

    it("should handle errors gracefully when storing search results", async () => {
      // Arrange
      const searchParams: youtube_v3.Params$Resource$Search$List = {
        q: "error test",
      };
      const searchResults: youtube_v3.Schema$SearchResult[] = [];

      mockCollection.updateOne.mockRejectedValue(
        new Error("Database connection failed")
      );

      // Spy on console.error
      const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation();

      // Act
      await cacheService.storeCachedSearchResults(searchParams, searchResults);

      // Assert
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        "Cache storage failed: Database connection failed"
      );

      consoleErrorSpy.mockRestore();
    });

    it("should handle errors gracefully when retrieving search results", async () => {
      // Arrange
      const searchParams: youtube_v3.Params$Resource$Search$List = {
        q: "error test",
      };

      mockCollection.findOne.mockRejectedValue(
        new Error("Database read failed")
      );

      // Spy on console.error
      const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation();

      // Act
      const result = await cacheService.getCachedSearchResults(searchParams);

      // Assert
      expect(result).toBeNull();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        "Cache retrieval failed: Database read failed"
      );

      consoleErrorSpy.mockRestore();
    });
  });

  describe("getVideoListCache", () => {
    it("should retrieve a valid video list from cache", async () => {
      // Arrange
      const channelId = "testChannel123";
      const videos: youtube_v3.Schema$Video[] = [
        {
          id: "video1",
          snippet: {
            title: "Video 1",
            channelId: channelId,
          },
        },
        {
          id: "video2",
          snippet: {
            title: "Video 2",
            channelId: channelId,
          },
        },
      ];

      const recentDate = new Date(Date.now() - 1000 * 60 * 60); // 1 hour ago
      const cachedVideoList: VideoListCache = {
        _id: channelId,
        videos,
        fetchedAt: recentDate,
      };

      mockCollection.findOne.mockResolvedValue(cachedVideoList);

      // Act
      const result = await cacheService.getVideoListCache(channelId);

      // Assert
      expect(mockDb.collection).toHaveBeenCalledWith("video_list_cache");
      expect(mockCollection.findOne).toHaveBeenCalledWith({ _id: channelId });
      expect(result).toEqual(cachedVideoList);
      expect(mockCollection.deleteOne).not.toHaveBeenCalled();
    });

    it("should return null and trigger deletion for an expired video list", async () => {
      // Arrange
      const channelId = "expiredChannel456";
      const videos: youtube_v3.Schema$Video[] = [
        {
          id: "oldVideo1",
          snippet: {
            title: "Old Video",
            channelId: channelId,
          },
        },
      ];

      // Create a date older than 72 hours (TTL)
      const oldDate = new Date(Date.now() - 1000 * 60 * 60 * 73); // 73 hours ago
      const expiredVideoList: VideoListCache = {
        _id: channelId,
        videos,
        fetchedAt: oldDate,
      };

      mockCollection.findOne.mockResolvedValue(expiredVideoList);
      mockCollection.deleteOne.mockResolvedValue({
        acknowledged: true,
        deletedCount: 1,
      } as any);

      // Act
      const result = await cacheService.getVideoListCache(channelId);

      // Assert
      expect(result).toBeNull();
      expect(mockCollection.deleteOne).toHaveBeenCalledWith({ _id: channelId });
      expect(mockCollection.deleteOne).toHaveBeenCalledTimes(1);
    });

    it("should return null when video list is not found", async () => {
      // Arrange
      const channelId = "nonExistentChannel";
      mockCollection.findOne.mockResolvedValue(null);

      // Act
      const result = await cacheService.getVideoListCache(channelId);

      // Assert
      expect(result).toBeNull();
      expect(mockCollection.findOne).toHaveBeenCalledWith({ _id: channelId });
      expect(mockCollection.deleteOne).not.toHaveBeenCalled();
    });

    it("should handle errors gracefully when retrieving video list", async () => {
      // Arrange
      const channelId = "errorChannel";
      mockCollection.findOne.mockRejectedValue(
        new Error("Database connection lost")
      );

      const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation();

      // Act
      const result = await cacheService.getVideoListCache(channelId);

      // Assert
      expect(result).toBeNull();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        `Video list cache retrieval failed for ${channelId}: Database connection lost`
      );

      consoleErrorSpy.mockRestore();
    });
  });

  describe("setVideoListCache", () => {
    it("should store video list cache successfully", async () => {
      // Arrange
      const channelId = "newChannel789";
      const videos: youtube_v3.Schema$Video[] = [
        {
          id: "newVideo1",
          snippet: {
            title: "New Video",
            channelId: channelId,
          },
        },
      ];

      mockCollection.updateOne.mockResolvedValue({
        acknowledged: true,
        modifiedCount: 1,
      } as any);

      // Act
      await cacheService.setVideoListCache(channelId, videos);

      // Assert
      expect(mockDb.collection).toHaveBeenCalledWith("video_list_cache");
      expect(mockCollection.updateOne).toHaveBeenCalledWith(
        { _id: channelId },
        {
          $set: {
            _id: channelId,
            videos,
            fetchedAt: expect.any(Date),
          },
        },
        { upsert: true }
      );
    });

    it("should handle errors gracefully when storing video list", async () => {
      // Arrange
      const channelId = "errorChannel";
      const videos: youtube_v3.Schema$Video[] = [];

      mockCollection.updateOne.mockRejectedValue(
        new Error("Write operation failed")
      );

      const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation();

      // Act
      await cacheService.setVideoListCache(channelId, videos);

      // Assert
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        `Video list cache storage failed for ${channelId}: Write operation failed`
      );

      consoleErrorSpy.mockRestore();
    });
  });

  describe("updateChannel", () => {
    it("should upsert a new channel's data", async () => {
      // Arrange
      const channelId = "newChannel001";
      const updates = {
        $set: {
          channelTitle: "New Channel",
          status: "candidate" as const,
          createdAt: new Date(),
          latestStats: {
            fetchedAt: new Date(),
            subscriberCount: 1000,
            videoCount: 50,
            viewCount: 100000,
          },
          analysisHistory: [],
        },
      };

      mockCollection.updateOne.mockResolvedValue({
        acknowledged: true,
        upsertedCount: 1,
        upsertedId: channelId,
      } as any);

      // Act
      await cacheService.updateChannel(channelId, updates);

      // Assert
      expect(mockDb.collection).toHaveBeenCalledWith("channels_cache");
      expect(mockCollection.updateOne).toHaveBeenCalledWith(
        { _id: channelId },
        updates,
        { upsert: true }
      );
    });

    it("should update an existing channel's data", async () => {
      // Arrange
      const channelId = "existingChannel002";
      const updates = {
        $set: {
          status: "analyzed_promising" as const,
          "latestStats.subscriberCount": 2000,
        },
        $push: {
          analysisHistory: {
            analyzedAt: new Date(),
            subscriberCountAtAnalysis: 2000,
            sourceVideoCount: 10,
            metrics: {
              STANDARD: {
                outlierVideoCount: 5,
                consistencyPercentage: 50,
              },
              STRONG: {
                outlierVideoCount: 3,
                consistencyPercentage: 30,
              },
            },
          },
        },
      };

      mockCollection.updateOne.mockResolvedValue({
        acknowledged: true,
        modifiedCount: 1,
      } as any);

      // Act
      await cacheService.updateChannel(channelId, updates);

      // Assert
      expect(mockCollection.updateOne).toHaveBeenCalledWith(
        { _id: channelId },
        updates,
        { upsert: true }
      );
    });

    it("should throw error when update operation fails", async () => {
      // Arrange
      const channelId = "errorChannel";
      const updates = { $set: { status: "candidate" as const } };

      mockCollection.updateOne.mockRejectedValue(
        new Error("Update operation failed")
      );

      const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation();

      // Act & Assert
      await expect(
        cacheService.updateChannel(channelId, updates)
      ).rejects.toThrow("Update operation failed");

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        `Failed to update channel cache for ${channelId}: Update operation failed`
      );

      consoleErrorSpy.mockRestore();
    });
  });

  describe("findChannelsByIds", () => {
    it("should find multiple existing channels by their IDs", async () => {
      // Arrange
      const channelIds = ["channel1", "channel2", "channel3"];
      const mockChannels: ChannelCache[] = [
        {
          _id: "channel1",
          channelTitle: "Channel 1",
          createdAt: new Date(),
          status: "candidate",
          latestStats: {
            fetchedAt: new Date(),
            subscriberCount: 1000,
            videoCount: 10,
            viewCount: 10000,
          },
          analysisHistory: [],
        },
        {
          _id: "channel2",
          channelTitle: "Channel 2",
          createdAt: new Date(),
          status: "analyzed_promising",
          latestStats: {
            fetchedAt: new Date(),
            subscriberCount: 2000,
            videoCount: 20,
            viewCount: 20000,
          },
          analysisHistory: [],
        },
        {
          _id: "channel3",
          channelTitle: "Channel 3",
          createdAt: new Date(),
          status: "archived_too_old",
          latestStats: {
            fetchedAt: new Date(),
            subscriberCount: 3000,
            videoCount: 30,
            viewCount: 30000,
          },
          analysisHistory: [],
        },
      ];

      // Create a mock cursor
      const mockCursor = {
        toArray: jest.fn().mockResolvedValue(mockChannels),
      } as unknown as FindCursor<ChannelCache>;

      mockCollection.find.mockReturnValue(mockCursor);

      // Act
      const result = await cacheService.findChannelsByIds(channelIds);

      // Assert
      expect(mockDb.collection).toHaveBeenCalledWith("channels_cache");
      expect(mockCollection.find).toHaveBeenCalledWith({
        _id: { $in: channelIds },
      });
      expect(result).toEqual(mockChannels);
      expect(result).toHaveLength(3);
    });

    it("should return empty array when no channels match the IDs", async () => {
      // Arrange
      const channelIds = ["nonexistent1", "nonexistent2"];

      const mockCursor = {
        toArray: jest.fn().mockResolvedValue([]),
      } as unknown as FindCursor<ChannelCache>;

      mockCollection.find.mockReturnValue(mockCursor);

      // Act
      const result = await cacheService.findChannelsByIds(channelIds);

      // Assert
      expect(mockCollection.find).toHaveBeenCalledWith({
        _id: { $in: channelIds },
      });
      expect(result).toEqual([]);
    });

    it("should handle partial matches when some channels exist", async () => {
      // Arrange
      const channelIds = ["exists1", "notExists", "exists2"];
      const mockChannels: ChannelCache[] = [
        {
          _id: "exists1",
          channelTitle: "Existing Channel 1",
          createdAt: new Date(),
          status: "candidate",
          latestStats: {
            fetchedAt: new Date(),
            subscriberCount: 500,
            videoCount: 5,
            viewCount: 5000,
          },
          analysisHistory: [],
        },
        {
          _id: "exists2",
          channelTitle: "Existing Channel 2",
          createdAt: new Date(),
          status: "candidate",
          latestStats: {
            fetchedAt: new Date(),
            subscriberCount: 600,
            videoCount: 6,
            viewCount: 6000,
          },
          analysisHistory: [],
        },
      ];

      const mockCursor = {
        toArray: jest.fn().mockResolvedValue(mockChannels),
      } as unknown as FindCursor<ChannelCache>;

      mockCollection.find.mockReturnValue(mockCursor);

      // Act
      const result = await cacheService.findChannelsByIds(channelIds);

      // Assert
      expect(result).toEqual(mockChannels);
      expect(result).toHaveLength(2);
      expect(result.map((c) => c._id)).toEqual(["exists1", "exists2"]);
    });

    it("should throw error when find operation fails", async () => {
      // Arrange
      const channelIds = ["channel1"];

      const mockCursor = {
        toArray: jest
          .fn()
          .mockRejectedValue(new Error("Database query failed")),
      } as unknown as FindCursor<ChannelCache>;

      mockCollection.find.mockReturnValue(mockCursor);

      const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation();

      // Act & Assert
      await expect(cacheService.findChannelsByIds(channelIds)).rejects.toThrow(
        "Database query failed"
      );

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        "Failed to find channels by IDs: Database query failed"
      );

      consoleErrorSpy.mockRestore();
    });
  });

  describe("Edge Cases and Additional Coverage", () => {
    it("should handle empty search parameters correctly", async () => {
      // Arrange
      const searchParams: youtube_v3.Params$Resource$Search$List = {};
      const searchResults: youtube_v3.Schema$SearchResult[] = [];

      mockCollection.updateOne.mockResolvedValue({
        acknowledged: true,
        modifiedCount: 1,
      } as any);

      // Act
      await cacheService.storeCachedSearchResults(searchParams, searchResults);

      // Assert
      expect(mockCollection.updateOne).toHaveBeenCalled();
      const call = mockCollection.updateOne.mock.calls[0];
      expect(call[1].$set).toMatchObject({
        searchParams: {},
        results: [],
      });
    });

    it("should handle very large video lists correctly", async () => {
      // Arrange
      const channelId = "largeChannel";
      const videos: youtube_v3.Schema$Video[] = Array.from(
        { length: 1000 },
        (_, i) => ({
          id: `video${i}`,
          snippet: {
            title: `Video ${i}`,
            channelId,
          },
        })
      );

      mockCollection.updateOne.mockResolvedValue({
        acknowledged: true,
        modifiedCount: 1,
      } as any);

      // Act
      await cacheService.setVideoListCache(channelId, videos);

      // Assert
      expect(mockCollection.updateOne).toHaveBeenCalledWith(
        { _id: channelId },
        {
          $set: {
            _id: channelId,
            videos,
            fetchedAt: expect.any(Date),
          },
        },
        { upsert: true }
      );
    });

    it("should handle concurrent cache operations correctly", async () => {
      // Arrange
      const channelIds = ["ch1", "ch2", "ch3"];
      const promises = channelIds.map((id) =>
        cacheService.updateChannel(id, {
          $set: { status: "candidate" as const },
        })
      );

      mockCollection.updateOne.mockResolvedValue({
        acknowledged: true,
        modifiedCount: 1,
      } as any);

      // Act
      await Promise.all(promises);

      // Assert
      expect(mockCollection.updateOne).toHaveBeenCalledTimes(3);
      channelIds.forEach((id) => {
        expect(mockCollection.updateOne).toHaveBeenCalledWith(
          { _id: id },
          { $set: { status: "candidate" } },
          { upsert: true }
        );
      });
    });

    it("should handle non-Error objects in catch blocks", async () => {
      // Arrange
      const searchParams: youtube_v3.Params$Resource$Search$List = {
        q: "test",
      };

      // Mock findOne to throw a non-Error object
      mockCollection.findOne.mockRejectedValue("String error");

      const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation();

      // Act
      const result = await cacheService.getCachedSearchResults(searchParams);

      // Assert
      expect(result).toBeNull();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        "Cache retrieval failed: String error"
      );

      consoleErrorSpy.mockRestore();
    });

    it("should correctly calculate TTL for search cache", async () => {
      // Arrange
      const searchParams: youtube_v3.Params$Resource$Search$List = {
        q: "ttl test",
      };
      const results: youtube_v3.Schema$SearchResult[] = [];

      mockCollection.updateOne.mockResolvedValue({
        acknowledged: true,
        modifiedCount: 1,
      } as any);

      // Act
      await cacheService.storeCachedSearchResults(searchParams, results);

      // Assert
      const call = mockCollection.updateOne.mock.calls[0];
      const cacheDoc = call[1].$set as SearchCache;
      const ttlMs = cacheDoc.expiresAt.getTime() - cacheDoc.createdAt.getTime();
      const ttlHours = ttlMs / (1000 * 60 * 60);

      expect(ttlHours).toBe(24);
    });

    it("should correctly check TTL for video list cache", async () => {
      // Arrange
      const channelId = "ttlTestChannel";

      // Test boundary case: exactly 72 hours old (should be expired)
      const exactlyExpiredDate = new Date(Date.now() - 72 * 60 * 60 * 1000);
      const expiredVideoList: VideoListCache = {
        _id: channelId,
        videos: [],
        fetchedAt: exactlyExpiredDate,
      };

      mockCollection.findOne.mockResolvedValue(expiredVideoList);
      mockCollection.deleteOne.mockResolvedValue({
        acknowledged: true,
        deletedCount: 1,
      } as any);

      // Act
      const result = await cacheService.getVideoListCache(channelId);

      // Assert
      expect(result).toBeNull();
      expect(mockCollection.deleteOne).toHaveBeenCalledWith({ _id: channelId });

      // Reset mocks
      jest.clearAllMocks();

      // Test boundary case: just under 72 hours old (should be valid)
      const almostExpiredDate = new Date(
        Date.now() - (72 * 60 * 60 * 1000 - 1000)
      ); // 1 second under 72 hours
      const validVideoList: VideoListCache = {
        _id: channelId,
        videos: [],
        fetchedAt: almostExpiredDate,
      };

      mockCollection.findOne.mockResolvedValue(validVideoList);

      // Act
      const result2 = await cacheService.getVideoListCache(channelId);

      // Assert
      expect(result2).toEqual(validVideoList);
      expect(mockCollection.deleteOne).not.toHaveBeenCalled();
    });

    it("should handle special characters in search parameters", async () => {
      // Arrange
      const searchParams: youtube_v3.Params$Resource$Search$List = {
        q: "test & query | with <special> characters!",
        channelId: "UC_x5XG1OV2P6uZZ5FSM9Ttw",
        order: "date",
      };
      const results: youtube_v3.Schema$SearchResult[] = [];

      mockCollection.updateOne.mockResolvedValue({
        acknowledged: true,
        modifiedCount: 1,
      } as any);

      // Act
      await cacheService.storeCachedSearchResults(searchParams, results);

      // Assert
      expect(mockCollection.updateOne).toHaveBeenCalled();
      const call = mockCollection.updateOne.mock.calls[0];
      expect(call[1].$set.searchParams.q).toBe(
        "test & query | with <special> characters!"
      );
    });

    it("should handle empty channel ID arrays", async () => {
      // Arrange
      const emptyIds: string[] = [];

      const mockCursor = {
        toArray: jest.fn().mockResolvedValue([]),
      } as unknown as FindCursor<ChannelCache>;

      mockCollection.find.mockReturnValue(mockCursor);

      // Act
      const result = await cacheService.findChannelsByIds(emptyIds);

      // Assert
      expect(mockCollection.find).toHaveBeenCalledWith({
        _id: { $in: [] },
      });
      expect(result).toEqual([]);
    });

    it("should handle undefined values in search parameters", async () => {
      // Arrange
      const searchParams: youtube_v3.Params$Resource$Search$List = {
        q: "test",
        maxResults: undefined,
        pageToken: undefined,
      };

      const paramsString = JSON.stringify(
        searchParams,
        Object.keys(searchParams).sort()
      );
      const expectedHash = createHash("sha256")
        .update(paramsString)
        .digest("hex");

      mockCollection.findOne.mockResolvedValue(null);

      // Act
      const result = await cacheService.getCachedSearchResults(searchParams);

      // Assert
      expect(result).toBeNull();
      expect(mockCollection.findOne).toHaveBeenCalledWith({
        searchParamsHash: expectedHash,
        expiresAt: { $gt: expect.any(Date) },
      });
    });
  });
});
